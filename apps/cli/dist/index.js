#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
const apiUrl = (process.env.POSTBRIDGE_API_URL ?? 'http://localhost:8787').replace(/\/$/, '');
const apiKey = process.env.POSTBRIDGE_API_KEY;
function usage() {
    console.error(`Post Bridge CLI\n\nUsage:\n  postbridge accounts list\n  postbridge posts list [--status STATUS]\n  postbridge posts get POST_ID\n  postbridge posts create --caption TEXT --account CONNECTION_ID [--account CONNECTION_ID] [--scheduled-at ISO] [--draft]\n  postbridge posts update POST_ID [--caption TEXT] [--scheduled-at ISO] [--draft|--published]\n  postbridge posts delete POST_ID\n  postbridge analytics list [--provider PROVIDER]\n  postbridge ai caption --prompt TEXT [--language LANGUAGE] [--tone TONE] [--platform PLATFORM]\n  postbridge media upload-link --name FILE --mime-type MIME --size-bytes BYTES\n\nEnvironment:\n  POSTBRIDGE_API_KEY   API key created in the dashboard\n  POSTBRIDGE_API_URL   API URL (default: http://localhost:8787)`);
    process.exit(1);
    throw new Error('unreachable');
}
function option(args, name) {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
}
function allOptions(args, name) {
    const values = [];
    for (let index = 0; index < args.length; index += 1)
        if (args[index] === name && args[index + 1])
            values.push(args[index + 1]);
    return values;
}
async function request(path, init = {}) {
    if (!apiKey)
        throw new Error('POSTBRIDGE_API_KEY is required. Create a key in the dashboard first.');
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${apiKey}`);
    headers.set('accept', 'application/json');
    if (init.body)
        headers.set('content-type', 'application/json');
    const response = await fetch(`${apiUrl}${path}`, { ...init, headers });
    const body = await response.json().catch(() => ({}));
    if (!response.ok)
        throw new Error(`${response.status}: ${body.error ?? 'Request failed'}`);
    return body;
}
async function main() {
    const args = process.argv.slice(2);
    const [resource, action] = args;
    if (!resource)
        usage();
    if (resource === 'accounts' && action === 'list')
        return console.log(JSON.stringify((await request('/v1/social-accounts')).data, null, 2));
    if (resource === 'posts' && action === 'list') {
        const status = option(args, '--status');
        return console.log(JSON.stringify((await request(`/v1/posts${status ? `?status=${encodeURIComponent(status)}` : ''}`)).data, null, 2));
    }
    if (resource === 'posts' && action === 'get' && args[2])
        return console.log(JSON.stringify((await request(`/v1/posts/${encodeURIComponent(args[2])}`)).data, null, 2));
    if (resource === 'posts' && action === 'create') {
        const caption = option(args, '--caption');
        const accounts = allOptions(args, '--account');
        if (!caption || !accounts.length)
            usage();
        const scheduledAt = option(args, '--scheduled-at');
        const connected = (await request('/v1/social-accounts')).data;
        const destinations = accounts.map((connectionId) => { const account = connected.find((item) => item.id === connectionId); if (!account)
            throw new Error(`Unknown connection: ${connectionId}`); return { connectionId, provider: account.provider }; });
        const body = { caption, isDraft: args.includes('--draft'), scheduledFor: scheduledAt, destinations };
        return console.log(JSON.stringify((await request('/v1/posts', { method: 'POST', body: JSON.stringify(body) })).data, null, 2));
    }
    if (resource === 'posts' && action === 'bulk') {
        const file = option(args, '--file');
        if (!file)
            usage();
        const parsed = JSON.parse(await readFile(file, 'utf8'));
        const posts = Array.isArray(parsed) ? parsed : parsed.posts;
        if (!Array.isArray(posts) || posts.length < 1 || posts.length > 100)
            throw new Error('Bulk input must be an array of 1 to 100 posts, or an object with a posts array');
        return console.log(JSON.stringify(await request('/v1/posts/bulk', { method: 'POST', body: JSON.stringify({ posts }) }), null, 2));
    }
    if (resource === 'posts' && action === 'update' && args[2]) {
        const body = {};
        const caption = option(args, '--caption');
        const scheduledFor = option(args, '--scheduled-at');
        if (caption !== undefined)
            body.caption = caption;
        if (scheduledFor !== undefined)
            body.scheduledFor = scheduledFor;
        if (args.includes('--draft'))
            body.isDraft = true;
        if (args.includes('--published'))
            body.isDraft = false;
        return console.log(JSON.stringify((await request(`/v1/posts/${encodeURIComponent(args[2])}`, { method: 'PATCH', body: JSON.stringify(body) })).data, null, 2));
    }
    if (resource === 'posts' && action === 'delete' && args[2])
        return console.log(JSON.stringify(await request(`/v1/posts/${encodeURIComponent(args[2])}`, { method: 'DELETE' }), null, 2));
    if (resource === 'analytics' && action === 'list') {
        const provider = option(args, '--provider');
        return console.log(JSON.stringify((await request(`/v1/analytics${provider ? `?provider=${encodeURIComponent(provider)}` : ''}`)).data, null, 2));
    }
    if (resource === 'ai' && action === 'caption') {
        const prompt = option(args, '--prompt');
        if (!prompt)
            usage();
        return console.log(JSON.stringify(await request('/v1/ai/caption', { method: 'POST', body: JSON.stringify({ prompt, language: option(args, '--language'), tone: option(args, '--tone'), platform: option(args, '--platform') }) }), null, 2));
    }
    if (resource === 'media' && action === 'upload-link') {
        const name = option(args, '--name');
        const mimeType = option(args, '--mime-type');
        const sizeBytes = option(args, '--size-bytes');
        if (!name || !mimeType || !sizeBytes)
            usage();
        return console.log(JSON.stringify(await request('/v1/media/upload-url', { method: 'POST', body: JSON.stringify({ fileName: name, mimeType, byteSize: Number(sizeBytes) }) }), null, 2));
    }
    usage();
}
main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
