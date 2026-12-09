const REPOSITORY = 'ErikWahlstrom/dmi-vind-waves';
const WORKFLOWS = `https://api.github.com/repos/${REPOSITORY}/actions/workflows`;
const SNAPSHOT = `https://raw.githubusercontent.com/${REPOSITORY}/live-data/live-observations.json`;
const ONE_HOUR = 60 * 60 * 1000;

function githubHeaders(env) {
    if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN secret is missing');
    return {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'dmi-forecast-scheduler'
    };
}

async function recentRuns(workflow, headers, request) {
    const runs = await request(`${WORKFLOWS}/${workflow}/runs?branch=main&per_page=5`, { headers });
    if (!runs.ok) throw new Error(`Cannot check ${workflow}: GitHub HTTP ${runs.status}`);
    const data = await runs.json();
    if (!Array.isArray(data.workflow_runs)) throw new Error('Invalid GitHub workflow response');
    return data.workflow_runs;
}

async function dispatch(workflow, body, headers, request) {
    const response = await request(`${WORKFLOWS}/${workflow}/dispatches`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: 'main', ...body })
    });
    if (!response.ok) throw new Error(`Cannot start ${workflow}: GitHub HTTP ${response.status}`);
}

function blocksDispatch(run, now) {
    if (run.status === 'completed') return false;
    const queuedSince = Date.parse(run.updated_at || run.created_at);
    return !(run.status === 'queued' && now - queuedSince >= ONE_HOUR);
}

export async function triggerRefresh(env, request = fetch, now = Date.now()) {
    const workflow = 'runinfo.yml';
    const headers = githubHeaders(env);
    const runs = await recentRuns(workflow, headers, request);
    if (runs.some(run => blocksDispatch(run, now))) {
        return 'Refresh already queued or running';
    }
    await dispatch(workflow, {}, headers, request);
    return 'Forecast refresh requested';
}

export async function checkLiveSnapshot(env, request = fetch, now = Date.now()) {
    const response = await request(SNAPSHOT);
    if (!response.ok) throw new Error(`Cannot check live snapshot: HTTP ${response.status}`);
    const snapshot = await response.json();
    const checked = Date.parse(snapshot?.checked);
    if (snapshot?.schema !== 1 || !Number.isFinite(checked)) throw new Error('Invalid live snapshot timestamp');
    const timestamp = new Date(checked).toISOString();
    if (now - checked < ONE_HOUR) return `Live station snapshot current (${timestamp})`;

    const workflow = 'live-stale-alert.yml';
    const headers = githubHeaders(env);
    const runs = await recentRuns(workflow, headers, request);
    if (runs.some(run => run.display_title === `Live station snapshot stale (${timestamp})` &&
        (blocksDispatch(run, now) || run.conclusion === 'failure'))) {
        return `Live station snapshot already reported (${timestamp})`;
    }
    await dispatch(workflow, { inputs: { snapshot_checked: timestamp } }, headers, request);
    return `Live station snapshot alert requested (${timestamp})`;
}

export default {
    async scheduled(controller, env) {
        const check = controller.cron === '7,27,47 * * * *' ? triggerRefresh : checkLiveSnapshot;
        console.log(await check(env));
    }
};
