import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildAgyPromptArgs,
  isAuthorizedRequest,
  listHomeWorkspaceFolders,
  limitTrajectoryStepsForClient,
  normalizeSendUserCascadeMessageBody,
  parseLanguageServerLogPorts,
  parseLanguageServerProcessLine,
  pickTailscaleIp
} from '../bridge.js';

test('picks a Tailscale IPv4 address from CLI output', () => {
  assert.equal(pickTailscaleIp('fd7a:115c:a1e0::1\n100.82.50.109\n'), '100.82.50.109');
  assert.equal(pickTailscaleIp('127.0.0.1\n'), null);
});

test('parses Antigravity language server process credentials', () => {
  const line = 'amitt 12345 0.0 0.1 /Applications/Antigravity.app/language_server --csrf_token abc-123 --http_port 5010 --https_port 5011';
  assert.deepEqual(parseLanguageServerProcessLine(line), {
    pid: 12345,
    csrfToken: 'abc-123',
    httpPort: 5010,
    httpsPort: 5011
  });
  assert.equal(parseLanguageServerProcessLine('amitt 1 grep language_server'), null);
});

test('parses the latest language server ports from logs', () => {
  const ports = parseLanguageServerLogPorts(`
old listening on random port at 3000 for HTTP
old listening on random port at 3001 for HTTPS (gRPC)
new listening on random port at 58502 for HTTP
new listening on random port at 58501 for HTTPS (gRPC)
`);
  assert.deepEqual(ports, { httpPort: 58502, httpsPort: 58501 });
});

test('checks bridge auth headers and query tokens', () => {
  assert.equal(isAuthorizedRequest({ headers: {}, query: {} }, ''), true);
  assert.equal(isAuthorizedRequest({ headers: { authorization: 'Bearer secret' }, query: {} }, 'secret'), true);
  assert.equal(isAuthorizedRequest({ headers: { 'x-bridge-token': 'secret' }, query: {} }, 'secret'), true);
  assert.equal(isAuthorizedRequest({ headers: {}, query: { token: 'secret' } }, 'secret'), true);
  assert.equal(isAuthorizedRequest({ headers: { cookie: 'ag_bridge_token=secret' }, query: {} }, 'secret'), true);
  assert.equal(isAuthorizedRequest({ headers: {}, query: { token: 'wrong' } }, 'secret'), false);
});

test('builds agy prompt args without shell interpolation', () => {
  const args = buildAgyPromptArgs({
    prompt: 'hello; rm -rf /',
    model: 'gemini-test',
    continueSession: true,
    extraDirs: ['/tmp/project']
  });
  assert.deepEqual(args.slice(0, 2), ['-p', 'hello; rm -rf /']);
  assert.equal(args.includes('--model'), true);
  assert.equal(args.includes('gemini-test'), true);
  assert.equal(args.includes('--continue'), true);
  assert.equal(args.includes('/tmp/project'), true);
});

test('lists visible home workspace folders with project-like names first', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-home-'));
  try {
    fs.mkdirSync(path.join(tempHome, 'Downloads'));
    fs.mkdirSync(path.join(tempHome, 'Projects'));
    fs.mkdirSync(path.join(tempHome, '.ssh'));
    fs.mkdirSync(path.join(tempHome, 'Library'));
    fs.writeFileSync(path.join(tempHome, 'notes.txt'), 'not a folder');

    const workspaces = listHomeWorkspaceFolders(tempHome);
    assert.deepEqual(workspaces.map(item => item.name), ['Projects', 'Downloads']);
    assert.deepEqual(workspaces[0], {
      name: 'Projects',
      path: path.join(tempHome, 'Projects'),
      relativePath: '~/Projects'
    });

    const withHidden = listHomeWorkspaceFolders(tempHome, { includeHidden: true });
    assert.equal(withHidden.some(item => item.name === '.ssh'), true);
    assert.equal(withHidden.some(item => item.name === 'Library'), false);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('preserves backend step indexes when trajectory is truncated', () => {
  const parsed = {
    trajectory: {
      steps: Array.from({ length: 5 }, (_, index) => ({ index }))
    }
  };
  limitTrajectoryStepsForClient(parsed, 2);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.totalStepsCount, 5);
  assert.equal(parsed.truncatedFromStepIndex, 3);
  assert.deepEqual(parsed.trajectory.steps.map(step => step.bridgeOriginalStepIndex), [3, 4]);
});

test('normalizes legacy image payloads to Antigravity media attachments', () => {
  const body = normalizeSendUserCascadeMessageBody({
    cascadeId: 'cascade-1',
    items: [{ text: 'describe this' }],
    images: [
      {
        base64_data: 'data:image/png;base64,aGVsbG8=',
        mime_type: 'image/png'
      }
    ]
  });

  assert.equal('images' in body, false);
  assert.equal(body.media.length, 1);
  assert.deepEqual(body.media[0], {
    mimeType: 'image/png',
    inlineData: 'aGVsbG8='
  });
});
