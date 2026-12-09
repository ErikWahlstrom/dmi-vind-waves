import assert from 'node:assert/strict';
import { checkLiveSnapshot, triggerRefresh } from '../cloudflare/worker.mjs';

const calls = [];
const env = { GITHUB_TOKEN: 'test-token' };
const result = await triggerRefresh(env, async (url, options) => {
    calls.push({ url, options });
    return calls.length === 1 ? Response.json({ workflow_runs: [{ status: 'completed' }] }) : new Response(null, { status: 204 });
});
assert.equal(result, 'Forecast refresh requested');
assert.equal(calls.length, 2);
assert.equal(calls[1].options.method, 'POST');
assert.deepEqual(JSON.parse(calls[1].options.body), { ref: 'main' });
assert.equal(calls[1].options.headers.Authorization, 'Bearer test-token');

for (const status of ['queued', 'in_progress', 'waiting']) {
    let requests = 0;
    const result = await triggerRefresh(env, async () => {
        requests++;
        return Response.json({ workflow_runs: [{ status }] });
    });
    assert.equal(result, 'Refresh already queued or running');
    assert.equal(requests, 1);
}
await assert.rejects(triggerRefresh({}), /secret is missing/);
await assert.rejects(triggerRefresh(env, async () => new Response(null, { status: 401 })), /GitHub HTTP 401/);
await assert.rejects(triggerRefresh(env, async () => Response.json({})), /Invalid GitHub workflow response/);
let count = 0;
await assert.rejects(triggerRefresh(env, async () => ++count === 1 ? Response.json({ workflow_runs: [] }) : new Response(null, { status: 503 })), /GitHub HTTP 503/);

const now = Date.parse('2026-12-09T10:00:00Z');
const hourAgo = '2026-12-09T09:00:00.000Z';
const recently = '2026-12-09T09:00:01.000Z';
for (const [run, shouldDispatch] of [
    [{ status: 'queued', created_at: hourAgo }, true],
    [{ status: 'queued', created_at: recently }, false],
    [{ status: 'queued', created_at: hourAgo, updated_at: recently }, false],
    [{ status: 'in_progress', created_at: hourAgo }, false],
    [{ status: 'waiting', created_at: hourAgo }, false]
]) {
    const result = await triggerRefresh(env, async (url, options) => {
        if (options.method === 'POST') return new Response(null, { status: 204 });
        return Response.json({ workflow_runs: [run] });
    }, now);
    assert.equal(result === 'Forecast refresh requested', shouldDispatch);
}

function snapshotRequests(checked, runs = []) {
    const calls = [];
    return { calls, request: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('live-observations.json')) return Response.json({ schema: 1, checked });
        if (url.includes('/runs?')) return Response.json({ workflow_runs: runs });
        return new Response(null, { status: 204 });
    } };
}

const fresh = snapshotRequests(recently);
assert.match(await checkLiveSnapshot(env, fresh.request, now), /current/);
assert.equal(fresh.calls.length, 1);

const stale = snapshotRequests(hourAgo);
assert.match(await checkLiveSnapshot(env, stale.request, now), /alert requested/);
assert.equal(stale.calls.length, 3);
assert.match(stale.calls[2].url, /\/live-stale-alert\.yml\/dispatches$/);
assert.deepEqual(JSON.parse(stale.calls[2].options.body), {
    ref: 'main', inputs: { snapshot_checked: hourAgo }
});

const title = `Live station snapshot stale (${hourAgo})`;
for (const [run, shouldDispatch] of [
    [{ display_title: title, status: 'completed', conclusion: 'failure' }, false],
    [{ display_title: title, status: 'queued', created_at: recently }, false],
    [{ display_title: title, status: 'queued', created_at: hourAgo }, true],
    [{ display_title: title, status: 'completed', conclusion: 'cancelled' }, true],
    [{ display_title: 'Live station snapshot stale (a different timestamp)', status: 'completed', conclusion: 'failure' }, true]
]) {
    const snapshot = snapshotRequests(hourAgo, [run]);
    await checkLiveSnapshot(env, snapshot.request, now);
    assert.equal(snapshot.calls.length, shouldDispatch ? 3 : 2);
}

await assert.rejects(checkLiveSnapshot(env, snapshotRequests('invalid').request, now), /Invalid live snapshot/);
await assert.rejects(checkLiveSnapshot(env, async () => new Response(null, { status: 503 }), now), /HTTP 503/);
console.log('Cloudflare scheduler checks passed: queue expiry, duplicate prevention, stale snapshot alerts and error handling.');
