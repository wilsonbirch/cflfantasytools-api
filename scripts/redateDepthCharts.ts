/**
 * Re-date the depth charts stored after their game: DepthChart.publishedAt
 * becomes 00:00 UTC on the game day the chart names (its printed date, else
 * the club's fixture in the week it prints) — see chartPublishedAt in
 * src/services/depthCharts/chartWeek.ts. The November 2026 backfill stamped
 * Sept–Oct charts 2026-11-08/09, so gameAlignments() could not attach them to
 * their games, and attached them to the Grey Cup instead.
 *
 * Only a chart whose publishedAt is after noon UTC the day after its game changes;
 * a chart posted on time, or one that names no game, is left as it is.
 *
 * DRY RUN by default: prints every chart's old and new publishedAt with the
 * evidence and writes nothing. --apply writes the rows that change.
 *
 * DATABASE_URL must be given explicitly — the script never reads .env:
 *
 *   DATABASE_URL=postgres://… npx tsx --env-file-if-exists=/dev/null \
 *       scripts/redateDepthCharts.ts --year 2026 [--team SSK] [--changed] [--apply]
 */
import { parseArgs } from 'node:util'

const { values } = parseArgs({
    options: {
        year: { type: 'string' },
        team: { type: 'string' },
        apply: { type: 'boolean', default: false },
        changed: { type: 'boolean', default: false },
    },
})

const url = process.env.DATABASE_URL
if (!url) {
    console.error('DATABASE_URL is not set. Pass it explicitly; this script never reads .env.')
    process.exit(1)
}
const year = Number(values.year)
if (!Number.isInteger(year) || year < 2000) {
    console.error('--year is required, e.g. --year 2026')
    process.exit(1)
}

const target = (() => {
    try {
        const u = new URL(url)
        return `${u.hostname}:${u.port || '5432'}${u.pathname}`
    } catch {
        return '(unparseable DATABASE_URL)'
    }
})()
const team = values.team?.toUpperCase()
console.log(
    `${values.apply ? 'APPLY' : 'DRY RUN'} against ${target}, year ${year}` +
        (team ? `, team ${team}` : ''),
)

// Imported only now, so the Prisma client is built from the URL checked above.
const { redateLateCharts } = await import('~/services/depthCharts/chartWeek.server')
const { db } = await import('~/lib/db.server')

const rows = await redateLateCharts({ year, team, apply: values.apply })
const iso = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ')
for (const r of rows) {
    if (values.changed && !r.changed) continue
    console.log(
        `${r.changed ? '*' : ' '} #${String(r.id).padEnd(5)} ${r.team.padEnd(3)} ` +
            `${iso(r.old)} → ${r.changed ? iso(r.new) : 'unchanged       '} ` +
            `| ${r.title} | ${r.evidence}`,
    )
}

const changed = rows.filter((r) => r.changed).length
console.log(
    `\n${rows.length} chart(s); ${changed} ${values.apply ? 'updated' : 'would change'}; ` +
        `${rows.filter((r) => r.evidence.endsWith('left as is')).length} name no game`,
)
if (!values.apply && changed) console.log('Nothing written. Re-run with --apply to write.')
await db.$disconnect()
