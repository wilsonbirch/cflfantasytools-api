// The depth-chart change alert: one email to each enabled subscriber of a club
// when a sweep finds a new chart (or a silent in-place replacement).
//
// Idempotent by design at two layers. The batchKey (chart-alert:{teamId}:
// {scrapeRunId}) keys the fan-out: EmailDelivery rows are created once per
// recipient under it, and a retried job resumes the QUEUED remainder instead
// of re-sending what already went. Each Resend request then carries an
// idempotency key derived from the batchKey and the recipients in it, so even
// a crash between "Resend accepted" and "rows updated" cannot double-send.
//
// A transient failure (5xx, 429, timeout) leaves the rows QUEUED with
// attempts + 1, so the job's retry ladder resends them under the same key; a
// 4xx, or MAX_SEND_ATTEMPTS transient failures, lands them FAILED for good.

import { db } from '~/lib/db.server'
import { HttpStatusError, isPermanentError } from '~/lib/jobErrors.server'
import { logger } from '~/lib/logger.server'
import { signUnsubscribeToken } from '~/lib/signedLinks.server'
import { BATCH_SIZE, emailEnabled, sendBatch, type OutboundEmail } from './resend.server'

const fileName = 'services/email/chartAlert'

/** Matches the job loop's ladder (dao/job MAX_ATTEMPTS): one row attempt per job attempt. */
export const MAX_SEND_ATTEMPTS = 5

/** Public base for links in emails; the api serves /unsubscribe itself. */
const publicUrl = (): string =>
    (process.env.PUBLIC_API_URL ?? 'https://cflfantasytools-api.fly.dev').replace(/\/$/, '')

export type ChartAlertSummary = {
    skipped: boolean
    queued: number
    sent: number
    /** Transiently failed this run and left QUEUED for the job's retry. */
    retrying: number
    /** Rows FAILED for good under this batchKey, this run or an earlier one. */
    failed: number
}

export async function sendChartAlert(
    teamId: number,
    scrapeRunId: number,
    added: number,
    revised: number,
    fetchImpl: typeof fetch = fetch,
): Promise<ChartAlertSummary> {
    if (!emailEnabled()) {
        logger.warn(fileName, 'RESEND_API_KEY/RESEND_FROM_EMAIL not set — alert skipped')
        return { skipped: true, queued: 0, sent: 0, retrying: 0, failed: 0 }
    }

    const team = await db.team.findUniqueOrThrow({
        where: { id: teamId },
        select: { name: true, slug: true },
    })
    const subs = await db.notificationSubscription.findMany({
        where: { teamId, enabled: true },
        select: { Account: { select: { id: true, uuid: true, email: true } } },
    })

    const batchKey = `chart-alert:${teamId}:${scrapeRunId}`
    // Fan out once, on the first run. A retry must rebuild exactly the chunks
    // (and so the idempotency keys) it tried before: a late subscriber's row
    // joining a chunk would change its key, and Resend would send that chunk
    // again even if it had accepted it the first time.
    if ((await db.emailDelivery.count({ where: { batchKey } })) === 0 && subs.length > 0) {
        await db.emailDelivery.createMany({
            data: subs.map((s) => ({
                accountId: s.Account.id,
                kind: 'chart-alert',
                toEmail: s.Account.email,
                batchKey,
            })),
        })
    }

    const queued = await db.emailDelivery.findMany({
        where: { batchKey, status: 'QUEUED' },
        orderBy: { id: 'asc' },
        // The row's own account, not today's subscriber list, so a retried
        // chunk's payload is identical to the first try's.
        select: { id: true, toEmail: true, attempts: true, Account: { select: { uuid: true } } },
    })

    const what =
        added > 0 && revised > 0
            ? `posted ${added} new depth chart(s) and replaced ${revised}`
            : added > 0
              ? `posted ${added === 1 ? 'a new depth chart' : `${added} new depth charts`}`
              : `replaced ${revised === 1 ? 'a depth chart' : `${revised} depth charts`} in place`
    const subject = `${team.name} ${added > 0 ? 'posted a new depth chart' : 'updated a depth chart'}`

    const summary: ChartAlertSummary = {
        skipped: false,
        queued: queued.length,
        sent: 0,
        retrying: 0,
        failed: 0,
    }
    for (let i = 0; i < queued.length; i += BATCH_SIZE) {
        const chunk = queued.slice(i, i + BATCH_SIZE)
        const emails: OutboundEmail[] = chunk.map((row) => {
            const unsubscribe = row.Account
                ? `${publicUrl()}/unsubscribe?token=${signUnsubscribeToken(row.Account.uuid, team.slug)}`
                : null
            return {
                to: row.toEmail,
                subject,
                text:
                    `${team.name} ${what}.\n\n` +
                    `You are receiving this because you subscribed to ${team.name} ` +
                    `depth-chart alerts on CFL Fantasy Tools.` +
                    (unsubscribe ? `\nUnsubscribe: ${unsubscribe}` : ''),
                ...(unsubscribe
                    ? {
                          headers: {
                              'List-Unsubscribe': `<${unsubscribe}>`,
                              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
                          },
                      }
                    : {}),
            }
        })
        // Keyed by the chunk's own delivery ids: stable across retries even if
        // an earlier chunk's membership shifted the offsets.
        const idempotencyKey = `${batchKey}:${chunk[0].id}-${chunk[chunk.length - 1].id}`
        try {
            const ids = await sendBatch(emails, idempotencyKey, fetchImpl)
            // All or nothing: a chunk left half SENT would retry as a smaller
            // chunk under a new key, and Resend would send the rest again.
            await db.$transaction(
                chunk.map((row, j) =>
                    db.emailDelivery.update({
                        where: { id: row.id },
                        data: { status: 'SENT', resendId: ids[j] || null },
                    }),
                ),
            )
            summary.sent += chunk.length
        } catch (err) {
            const error = err instanceof Error ? err.message : String(err)
            // A chunk's rows share one attempt count: they are created and sent together.
            const attempts = chunk[0].attempts + 1
            // A 409 may be Resend's concurrent_idempotent_requests: the first
            // request under this key is still running, so try again later.
            const conflict = err instanceof HttpStatusError && err.status === 409
            const giveUp = (isPermanentError(err) && !conflict) || attempts >= MAX_SEND_ATTEMPTS
            await db.emailDelivery.updateMany({
                where: { id: { in: chunk.map((r) => r.id) } },
                data: { status: giveUp ? 'FAILED' : 'QUEUED', error, attempts },
            })
            if (!giveUp) summary.retrying += chunk.length
            logger.warn(
                fileName,
                `${batchKey}: chunk failed (attempt ${attempts}, ${giveUp ? 'giving up' : 'will retry'}) — ${error}`,
            )
        }
    }
    summary.failed = await db.emailDelivery.count({ where: { batchKey, status: 'FAILED' } })

    logger.info(
        fileName,
        `${batchKey}: ${summary.sent} sent, ${summary.retrying} retrying, ` +
            `${summary.failed} failed of ${summary.queued} queued`,
    )
    return summary
}
