import { describe, expect, it, vi } from 'vitest'
import { db } from '~/lib/db.server'
import { isPermanentError } from '~/lib/jobErrors.server'
import { logger } from '~/lib/logger.server'
import { fetchFeed } from '~/services/gamezone/fetchFeed.server'
import { syncGameZone } from '~/services/gamezone/syncGameZone.server'

const SQUADS = [
    { id: 1, name: 'Ottawa REDBLACKS', abbreviation: 'OTT' },
    { id: 8, name: 'Saskatchewan Roughriders', abbreviation: 'SSK' },
]

const GAMEWEEKS = [
    {
        id: 1,
        feedId: 1420012,
        name: 'Week 1',
        status: 'complete',
        matches: [
            {
                id: 1,
                homeSquad: { id: 1, abbr: 'OTT' },
                awaySquad: { id: 8, abbr: 'SSK' },
                homeSquadScore: 27,
                awaySquadScore: 30,
                status: 'complete',
                date: '2026-06-04T19:30:00-04:00',
                venue: 'TD Place',
            },
        ],
    },
]

const PLAYERS = [
    {
        id: 100,
        feedId: 999,
        firstName: 'Test',
        lastName: 'Rider',
        squad: { id: 8, abbr: 'SSK' },
        status: 'available',
        cost: 12000,
        points: 88,
        position: 'quarterback',
        stats: { avgPoints: 11, stats: { pass_yds: 900 }, points: { gws: { '1': 20.6 } } },
    },
]

// A feed named in `statuses` answers with that HTTP status instead of its payload.
const stubFetch = (payloads: Record<string, unknown>, statuses: Record<string, number> = {}) =>
    vi.fn(async (url: string | URL | Request) => {
        const key = String(url).match(/\/([a-z]+)\.json/)?.[1] ?? ''
        if (statuses[key]) return new Response('', { status: statuses[key] })
        return new Response(JSON.stringify(payloads[key] ?? []), { status: 200 })
    }) as unknown as typeof fetch

// Riders first ON PURPOSE. With RESTART IDENTITY the Riders take our id 1 while
// Game Zone calls them squad 8, and Ottawa takes our id 2 while Game Zone calls
// them squad 1 — so the two id spaces demonstrably cross. Seeding the other way
// round would let a broken id-based join pass by coincidence.
async function seedTeams() {
    await db.team.createMany({
        data: [
            {
                slug: 'saskatchewan-roughriders',
                abbreviation: 'SSK',
                name: 'Saskatchewan Roughriders',
            },
            { slug: 'ottawa-redblacks', abbreviation: 'OTT', name: 'Ottawa REDBLACKS' },
        ],
    })
}

describe('fetchFeed', () => {
    it('records an OK snapshot and returns items', async () => {
        const r = await fetchFeed('squads', stubFetch({ squads: SQUADS }))
        expect(r.status).toBe('OK')
        const snap = await db.feedSnapshot.findFirstOrThrow({ where: { source: 'squads' } })
        expect(snap.status).toBe('OK')
        expect(snap.itemCount).toBe(2)
    })

    it('short-circuits an unchanged payload on its hash', async () => {
        const f = stubFetch({ squads: SQUADS })
        await fetchFeed('squads', f)
        const second = await fetchFeed('squads', f)
        // Most hourly runs land here — this is what makes the cadence cheap.
        expect(second.status).toBe('UNCHANGED')
    })

    it('records INVALID and keeps the payload when the shape changes', async () => {
        const r = await fetchFeed('squads', stubFetch({ squads: [{ id: 'not-a-number' }] }))
        expect(r.status).toBe('INVALID')
        const snap = await db.feedSnapshot.findFirstOrThrow({
            where: { source: 'squads', status: 'INVALID' },
        })
        // Retained so an upstream change is diagnosable after the fact.
        expect(snap.payload).not.toBeNull()
    })

    it('records INVALID when the body is not JSON at all', async () => {
        const notJson = vi.fn(
            async () => new Response('<html>maintenance</html>', { status: 200 }),
        ) as unknown as typeof fetch
        const r = await fetchFeed('squads', notJson)
        expect(r.status).toBe('INVALID')
        // An HTML error page served with a 200 is a real failure mode for S3.
        expect(r.status === 'INVALID' && r.error).toMatch(/not JSON/)
    })

    it('records FETCH_FAILED when the feed is unreachable', async () => {
        const failing = vi.fn(async () => {
            throw new Error('ECONNREFUSED')
        }) as unknown as typeof fetch
        const r = await fetchFeed('squads', failing)
        expect(r.status).toBe('FETCH_FAILED')
    })

    it('classifies a 403 as transient: S3 answers 403 for a missing key', async () => {
        const r = await fetchFeed('squads', stubFetch({}, { squads: 403 }))
        expect(r).toMatchObject({ status: 'FETCH_FAILED', permanent: false })
    })

    it('classifies a 404 as permanent', async () => {
        const r = await fetchFeed('squads', stubFetch({}, { squads: 404 }))
        expect(r).toMatchObject({ status: 'FETCH_FAILED', permanent: true })
    })
})

describe('syncGameZone', () => {
    it('maps squads to teams by abbreviation, never by id', async () => {
        await seedTeams()

        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: GAMEWEEKS, players: PLAYERS }),
        )
        await syncGameZone(2026)
        vi.unstubAllGlobals()

        const ssk = await db.team.findUniqueOrThrow({ where: { abbreviation: 'SSK' } })
        const ott = await db.team.findUniqueOrThrow({ where: { abbreviation: 'OTT' } })

        // The two id spaces cross: Game Zone squad 1 is Ottawa, but our id 1 is
        // the Riders. Joining on the integer would swap the two clubs' data.
        expect(ssk.id).toBe(1)
        expect(ssk.gameZoneSquadId).toBe(8)
        expect(ott.gameZoneSquadId).toBe(1)
        expect(ott.id).not.toBe(ott.gameZoneSquadId)
    })

    it('attaches players to the correct club', async () => {
        await seedTeams()
        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: GAMEWEEKS, players: PLAYERS }),
        )
        await syncGameZone(2026)
        vi.unstubAllGlobals()

        const player = await db.player.findFirstOrThrow({
            where: { gameZoneId: 100 },
            include: { Team: true },
        })
        expect(player.Team?.abbreviation).toBe('SSK')
        expect(player.position).toBe('QUARTERBACK')
    })

    it('captures a perishable stat snapshot on every changed pull', async () => {
        await seedTeams()
        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: GAMEWEEKS, players: PLAYERS }),
        )
        await syncGameZone(2026)
        vi.unstubAllGlobals()

        const snap = await db.playerStatSnapshot.findFirstOrThrow()
        // Salary and projection are the values the feed will overwrite next week
        // and can never be recovered.
        expect(snap.cost).toBe(12000)
        expect(snap.totalPoints).toBe(88)
    })

    it('records matches with both clubs resolved', async () => {
        await seedTeams()
        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: GAMEWEEKS, players: PLAYERS }),
        )
        await syncGameZone(2026)
        vi.unstubAllGlobals()

        const match = await db.match.findFirstOrThrow({
            include: { HomeTeam: true, AwayTeam: true },
        })
        expect(match.HomeTeam?.abbreviation).toBe('OTT')
        expect(match.AwayTeam?.abbreviation).toBe('SSK')
        expect(match.homeScore).toBe(27)
        // Owned by the play-by-play job, not this one.
        expect(match.geniusFixtureId).toBeNull()
    })

    it('leaves existing rows untouched when a feed goes malformed', async () => {
        await seedTeams()
        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: GAMEWEEKS, players: PLAYERS }),
        )
        await syncGameZone(2026)
        vi.unstubAllGlobals()
        const before = await db.player.count()

        // A truncated or reshaped feed must never be able to delete the dimension.
        vi.stubGlobal('fetch', stubFetch({ squads: [], gameweeks: [], players: [{ bogus: true }] }))
        await expect(syncGameZone(2026)).rejects.toThrow(/players: /)
        vi.unstubAllGlobals()

        expect(await db.player.count()).toBe(before)
    })

    it('fails the job, retryably, when every feed fails', async () => {
        vi.stubGlobal('fetch', stubFetch({}, { squads: 403, gameweeks: 403, players: 503 }))
        const err = await syncGameZone(2026).catch((e: unknown) => e)
        vi.unstubAllGlobals()

        // A success that captured nothing would hide the loss of perishable data.
        expect(err).toBeInstanceOf(Error)
        expect((err as Error).message).toMatch(/every Game Zone feed failed/)
        expect(isPermanentError(err)).toBe(false)
    })

    it('fails the job for good when every feed fails permanently', async () => {
        vi.stubGlobal('fetch', stubFetch({}, { squads: 404, gameweeks: 404, players: 410 }))
        const err = await syncGameZone(2026).catch((e: unknown) => e)
        vi.unstubAllGlobals()
        expect(isPermanentError(err)).toBe(true)
    })

    it('keeps an all-failed run retryable when one feed is merely malformed', async () => {
        // INVALID is never classed permanent: an HTML error page or a truncated
        // body can clear on a retry, so two 404s must not make the run final.
        vi.stubGlobal(
            'fetch',
            stubFetch({ players: [{ bogus: true }] }, { squads: 404, gameweeks: 404 }),
        )
        const err = await syncGameZone(2026).catch((e: unknown) => e)
        vi.unstubAllGlobals()
        expect((err as Error).message).toMatch(/every Game Zone feed failed.*players: /)
        expect(isPermanentError(err)).toBe(false)
    })

    it('succeeds with a warning when only some feeds fail', async () => {
        await seedTeams()
        const warn = vi.spyOn(logger, 'warn')
        vi.stubGlobal('fetch', stubFetch({ players: PLAYERS }, { squads: 403, gameweeks: 500 }))
        const summary = await syncGameZone(2026)
        vi.unstubAllGlobals()

        expect(summary.players).toBe(1)
        expect(summary.skipped).toEqual(['squads:FETCH_FAILED', 'gameweeks:FETCH_FAILED'])
        expect(warn).toHaveBeenCalledWith(
            'services/gamezone/syncGameZone',
            expect.stringMatching(/some feeds failed — squads: HTTP 403.*gameweeks: HTTP 500/),
        )
        warn.mockRestore()
    })

    it('fails the job, retryably, when the players feed alone fails', async () => {
        await seedTeams()
        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: GAMEWEEKS }, { players: 503 }),
        )
        const err = await syncGameZone(2026).catch((e: unknown) => e)
        vi.unstubAllGlobals()

        // Players carries the perishable salary history: losing it is a failure.
        expect((err as Error).message).toMatch(/players feed failed — players: HTTP 503/)
        expect(isPermanentError(err)).toBe(false)
        // The other feeds were still synced before the throw.
        const ott = await db.team.findUniqueOrThrow({ where: { abbreviation: 'OTT' } })
        expect(ott.gameZoneSquadId).toBe(1)
        expect(await db.match.count()).toBe(1)
    })

    it('fails the job for good when the players feed alone answers 404', async () => {
        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: GAMEWEEKS }, { players: 404 }),
        )
        const err = await syncGameZone(2026).catch((e: unknown) => e)
        vi.unstubAllGlobals()
        expect((err as Error).message).toMatch(/players feed failed/)
        expect(isPermanentError(err)).toBe(true)
    })

    it('fails the job, retryably, when the players feed alone is malformed', async () => {
        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: GAMEWEEKS, players: [{ bogus: true }] }),
        )
        const err = await syncGameZone(2026).catch((e: unknown) => e)
        vi.unstubAllGlobals()
        expect((err as Error).message).toMatch(/players feed failed — players: /)
        expect(isPermanentError(err)).toBe(false)
    })

    it('succeeds with a warning when only the squads feed fails', async () => {
        await seedTeams()
        const warn = vi.spyOn(logger, 'warn')
        vi.stubGlobal(
            'fetch',
            stubFetch({ gameweeks: GAMEWEEKS, players: PLAYERS }, { squads: 404 }),
        )
        const summary = await syncGameZone(2026)
        vi.unstubAllGlobals()

        expect(summary.players).toBe(1)
        expect(summary.skipped).toEqual(['squads:FETCH_FAILED'])
        expect(warn).toHaveBeenCalledWith(
            'services/gamezone/syncGameZone',
            expect.stringMatching(/some feeds failed — squads: HTTP 404/),
        )
        warn.mockRestore()
    })

    it('ingests a sparse feed where every optional field is absent', async () => {
        await seedTeams()
        // Real feeds carry inactive players with no squad, cost, points or stats,
        // and upcoming matches with no score or venue. None of that is an error.
        const sparsePlayers = [{ id: 500, firstName: 'No', lastName: 'Data' }]
        const sparseGameweeks = [
            {
                id: 9,
                name: 'Week 9',
                status: 'upcoming',
                matches: [{ id: 90, status: 'upcoming' }],
            },
        ]
        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: sparseGameweeks, players: sparsePlayers }),
        )
        const summary = await syncGameZone(2026)
        vi.unstubAllGlobals()

        expect(summary.skipped).toEqual([])
        const player = await db.player.findFirstOrThrow({ where: { gameZoneId: 500 } })
        expect(player.teamId).toBeNull()
        expect(player.position).toBe('OTHER')

        const match = await db.match.findFirstOrThrow({ where: { gameZoneId: 90 } })
        expect(match.homeTeamId).toBeNull()
        expect(match.homeScore).toBeNull()
        expect(match.date).toBeNull()
    })

    it('ages out an absent player instead of deleting them', async () => {
        await seedTeams()
        vi.stubGlobal(
            'fetch',
            stubFetch({ squads: SQUADS, gameweeks: GAMEWEEKS, players: PLAYERS }),
        )
        await syncGameZone(2026)

        // Same shape, different content, so the hash changes and the sync runs.
        vi.stubGlobal(
            'fetch',
            stubFetch({
                squads: SQUADS,
                gameweeks: GAMEWEEKS,
                players: [{ ...PLAYERS[0], id: 101, lastName: 'Replacement' }],
            }),
        )
        await syncGameZone(2026)
        vi.unstubAllGlobals()

        const gone = await db.player.findFirstOrThrow({ where: { gameZoneId: 100 } })
        // Still present, with their history — a released player's season stats
        // stay meaningful, and an upstream glitch must not destroy rows.
        expect(gone.missedSyncs).toBe(1)
        expect(gone.isActive).toBe(true)
    })
})
