import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '~/lib/db.server'
import { __setAppSecretForTest, signUnsubscribeToken } from '~/lib/signedLinks.server'
import { MAX_SEND_ATTEMPTS, sendChartAlert } from '~/services/email/chartAlert.server'

// The Resend API is never hit: fetch is injected, and what the service sends
// over it is exactly what these tests assert on.

let teamId: number

beforeEach(async () => {
    process.env.RESEND_API_KEY = 'test-key'
    process.env.RESEND_FROM_EMAIL = 'CFL Fantasy Tools <alerts@alerts.example.com>'
    __setAppSecretForTest('test-secret')
    const team = await db.team.create({
        data: { slug: 'calgary-stampeders', abbreviation: 'CGY', name: 'Calgary Stampeders' },
    })
    teamId = team.id
    let n = 0
    for (const email of ['a@example.com', 'b@example.com']) {
        const account = await db.account.create({
            data: { email, password: 'x', uuid: `uuid-${(n += 1)}` },
        })
        await db.notificationSubscription.create({
            data: { accountId: account.id, teamId, enabled: true },
        })
    }
    // A disabled subscriber must never be emailed.
    const off = await db.account.create({
        data: { email: 'off@example.com', password: 'x', uuid: 'uuid-off' },
    })
    await db.notificationSubscription.create({
        data: { accountId: off.id, teamId, enabled: false },
    })
})

afterEach(() => {
    delete process.env.RESEND_API_KEY
    delete process.env.RESEND_FROM_EMAIL
})

type Sent = { url: string; headers: Record<string, string>; body: unknown[] }

const capture = (sent: Sent[], status = 200) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as unknown[]
        sent.push({
            url: String(input),
            headers: (init?.headers ?? {}) as Record<string, string>,
            body,
        })
        return status === 200
            ? new Response(
                  JSON.stringify({ data: body.map((_, i) => ({ id: `re_${sent.length}_${i}` })) }),
                  { status: 200 },
              )
            : new Response('{"message":"nope"}', { status })
    }) as unknown as typeof fetch

describe('sendChartAlert', () => {
    it('emails every enabled subscriber once and records the Resend ids', async () => {
        const sent: Sent[] = []
        const summary = await sendChartAlert(teamId, 101, 1, 0, capture(sent))
        expect(summary).toMatchObject({ skipped: false, queued: 2, sent: 2, failed: 0 })

        expect(sent).toHaveLength(1)
        const emails = sent[0].body as {
            to: string
            subject: string
            text: string
            headers?: Record<string, string>
        }[]
        expect(emails.map((e) => e.to).sort()).toEqual(['a@example.com', 'b@example.com'])
        expect(emails[0].subject).toBe('Calgary Stampeders posted a new depth chart')
        expect(sent[0].headers['idempotency-key']).toMatch(/^chart-alert:\d+:101:/)

        // The unsubscribe link is the signed token, present in text and header.
        const a = emails.find((e) => e.to === 'a@example.com')!
        expect(a.text).toContain(
            `/unsubscribe?token=${signUnsubscribeToken('uuid-1', 'calgary-stampeders')}`,
        )
        expect(a.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')

        const rows = await db.emailDelivery.findMany({ orderBy: { id: 'asc' } })
        expect(rows).toHaveLength(2)
        expect(rows.every((r) => r.status === 'SENT' && r.resendId)).toBe(true)
    })

    it('is idempotent: a retried job sends nothing new', async () => {
        const sent: Sent[] = []
        await sendChartAlert(teamId, 101, 1, 0, capture(sent))
        const second = await sendChartAlert(teamId, 101, 1, 0, capture(sent))
        expect(second).toMatchObject({ queued: 0, sent: 0 })
        expect(sent).toHaveLength(1)
        expect(await db.emailDelivery.count()).toBe(2)
    })

    it('leaves a 5xx batch QUEUED, and the retry sends it once under the same key', async () => {
        // A Resend that honours idempotency keys, and whose first answer is a
        // 500 *after* accepting the batch: the ambiguous failure a retry must
        // not turn into a second email.
        const keys: string[] = []
        const bodies: unknown[][] = []
        const delivered = new Map<string, unknown[]>()
        const resend = (async (_input: string | URL | Request, init?: RequestInit) => {
            const key = (init?.headers as Record<string, string>)['idempotency-key']
            keys.push(key)
            const body = JSON.parse(String(init?.body)) as unknown[]
            bodies.push(body)
            if (!delivered.has(key)) delivered.set(key, body)
            return keys.length === 1
                ? new Response('{"message":"internal"}', { status: 500 })
                : new Response(JSON.stringify({ data: body.map((_, i) => ({ id: `re_${i}` })) }), {
                      status: 200,
                  })
        }) as unknown as typeof fetch

        const first = await sendChartAlert(teamId, 101, 0, 1, resend)
        expect(first).toMatchObject({ sent: 0, retrying: 2, failed: 0 })
        let rows = await db.emailDelivery.findMany({ orderBy: { id: 'asc' } })
        expect(rows.every((r) => r.status === 'QUEUED' && r.attempts === 1)).toBe(true)
        expect(rows[0].error).toContain('500')

        const retry = await sendChartAlert(teamId, 101, 0, 1, resend)
        expect(retry).toMatchObject({ queued: 2, sent: 2, retrying: 0, failed: 0 })
        expect(keys).toHaveLength(2)
        expect(keys[1]).toBe(keys[0])
        // Same key with a changed body is a 409 from Resend, not a dedupe.
        expect(bodies[1]).toEqual(bodies[0])
        expect(delivered.size).toBe(1)
        rows = await db.emailDelivery.findMany({ orderBy: { id: 'asc' } })
        expect(rows.every((r) => r.status === 'SENT' && r.resendId)).toBe(true)
    })

    it('fails a batch Resend refuses with a 4xx for good, without retrying it', async () => {
        const sent: Sent[] = []
        const summary = await sendChartAlert(teamId, 101, 1, 0, capture(sent, 422))
        expect(summary).toMatchObject({ sent: 0, retrying: 0, failed: 2 })
        const rows = await db.emailDelivery.findMany()
        expect(rows.every((r) => r.status === 'FAILED' && r.error?.includes('422'))).toBe(true)

        // A rerun sends nothing, and still reports the failure.
        const retry = await sendChartAlert(teamId, 101, 1, 0, capture(sent))
        expect(retry).toMatchObject({ queued: 0, sent: 0, failed: 2 })
        expect(sent).toHaveLength(1)
    })

    it('retries a rate limit like a 5xx', async () => {
        expect(await sendChartAlert(teamId, 102, 1, 0, capture([], 429))).toMatchObject({
            retrying: 2,
            failed: 0,
        })
    })

    it('retries a 409 (the first request under the key may still be running)', async () => {
        expect(await sendChartAlert(teamId, 102, 1, 0, capture([], 409))).toMatchObject({
            retrying: 2,
            failed: 0,
        })
    })

    it('marks an accepted chunk SENT all or nothing', async () => {
        // Resend accepts, but both ids are the same: the second row's update
        // breaks resendId's unique index. Neither row may read SENT, or the
        // retry would resend the other one as a new chunk under a new key.
        const sameIds = (async (_input: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as unknown[]
            return new Response(JSON.stringify({ data: body.map(() => ({ id: 're_dup' })) }), {
                status: 200,
            })
        }) as unknown as typeof fetch
        expect(await sendChartAlert(teamId, 101, 1, 0, sameIds)).toMatchObject({
            sent: 0,
            retrying: 2,
        })
        const rows = await db.emailDelivery.findMany()
        expect(rows.every((r) => r.status === 'QUEUED' && r.resendId === null)).toBe(true)
    })

    it(`gives up after ${MAX_SEND_ATTEMPTS} transient failures and reports it`, async () => {
        const sent: Sent[] = []
        for (let i = 1; i < MAX_SEND_ATTEMPTS; i += 1) {
            expect(await sendChartAlert(teamId, 101, 1, 0, capture(sent, 503))).toMatchObject({
                retrying: 2,
                failed: 0,
            })
        }
        const last = await sendChartAlert(teamId, 101, 1, 0, capture(sent, 503))
        expect(last).toMatchObject({ sent: 0, retrying: 0, failed: 2 })
        const rows = await db.emailDelivery.findMany()
        expect(rows.every((r) => r.status === 'FAILED' && r.attempts === MAX_SEND_ATTEMPTS)).toBe(
            true,
        )
        expect(new Set(sent.map((s) => s.headers['idempotency-key'])).size).toBe(1)

        const after = await sendChartAlert(teamId, 101, 1, 0, capture(sent))
        expect(after).toMatchObject({ queued: 0, sent: 0, failed: 2 })
        expect(sent).toHaveLength(MAX_SEND_ATTEMPTS)
    })

    it('does not add a late subscriber to a retried batch (its key would change)', async () => {
        await sendChartAlert(teamId, 101, 1, 0, capture([], 500))
        const late = await db.account.create({
            data: { email: 'late@example.com', password: 'x', uuid: 'uuid-late' },
        })
        await db.notificationSubscription.create({
            data: { accountId: late.id, teamId, enabled: true },
        })
        const sent: Sent[] = []
        expect(await sendChartAlert(teamId, 101, 1, 0, capture(sent))).toMatchObject({ sent: 2 })
        expect((sent[0].body as { to: string }[]).map((e) => e.to).sort()).toEqual([
            'a@example.com',
            'b@example.com',
        ])
    })

    it('skips entirely when sending is not configured', async () => {
        delete process.env.RESEND_API_KEY
        const summary = await sendChartAlert(teamId, 101, 1, 0, capture([]))
        expect(summary.skipped).toBe(true)
        expect(await db.emailDelivery.count()).toBe(0)
    })
})
