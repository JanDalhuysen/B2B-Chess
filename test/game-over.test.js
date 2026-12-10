import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

const entryPoint = fileURLToPath(new URL('../server.js', import.meta.url));
const human = { kind: 'human' };

async function launch(t, cwd) {
  const server = spawn(process.execPath, [entryPoint], {
    cwd,
    env: { ...process.env, PORT: '0' },
  });
  const lines = createInterface({ input: server.stdout });
  const exited = once(server, 'exit');
  t.after(async () => {
    lines.close();
    server.kill();
    await exited;
  });

  const prefix = 'Server is running at ';
  const [ready] = await waitFor(t, lines, 'line', (line) => line.startsWith(prefix));
  const url = ready.slice(prefix.length);
  const socket = io(url, { reconnection: false });
  t.after(() => socket.close());
  await once(socket, 'connect', { signal: t.signal });
  return { server, lines, socket, url };
}

async function waitFor(t, emitter, event, predicate) {
  for await (const args of on(emitter, event, { signal: t.signal })) {
    if (predicate(...args)) return args;
  }
}

async function startGame(t, socket, black = human) {
  const started = waitFor(t, socket, 'gameStatus', (status) => status === 'White human to move');
  socket.emit('startGame', { white: human, black });
  await started;
}

async function play(t, socket, move) {
  const next = once(socket, 'gameStatus', { signal: t.signal });
  socket.emit('makeMove', move);
  return (await next)[0];
}

async function assertGameOver(t, socket, playFinalMove, status, result, precedingStatuses = []) {
  const statuses = [];
  const recordStatus = (message) => statuses.push(message);
  socket.on('gameStatus', recordStatus);
  const board = waitFor(t, socket, 'boardState', (_fen, finished) => finished);
  const pgn = waitFor(t, socket, 'gamePgn', (notation) => notation.endsWith(result));
  await playFinalMove();
  const [, finished] = await board;
  const [notation] = await pgn;
  assert.equal(finished, true);
  assert.ok(notation.includes(`[Result "${result}"]`), notation);
  assert.ok(notation.endsWith(result), notation);

  // Starting again on the same socket also checks that the old turn loop stopped.
  await startGame(t, socket);
  socket.off('gameStatus', recordStatus);
  assert.deepEqual(statuses, [...precedingStatuses, status, 'Game started!', 'White human to move']);
}

test('the browser move path records Fool’s Mate and allows a new game', { timeout: 8000 }, async (t) => {
  const { socket, url } = await launch(t);
  assert.equal((await fetch(url)).status, 200);
  await startGame(t, socket);
  for (const move of ['f3', 'e5', 'g4']) await play(t, socket, move);
  await assertGameOver(t, socket, () => play(t, socket, 'Qh4#'), 'Game over. Black wins by checkmate.', '0-1');
});

test('the MCP move tool records a threefold repetition draw', { timeout: 8000 }, async (t) => {
  const { server, lines, socket } = await launch(t);
  await startGame(t, socket);
  for (const move of ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1']) await play(t, socket, move);

  async function rpc(id, method, params) {
    const response = waitFor(t, lines, 'line', (line) => line.startsWith('{') && JSON.parse(line).id === id);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return JSON.parse((await response)[0]).result;
  }

  await rpc(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'game-over-test', version: '1.0.0' },
  });
  server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

  await assertGameOver(
    t,
    socket,
    async () => {
      const move = await rpc(2, 'tools/call', { name: 'make_move', arguments: { move: 'Ng8' } });
      assert.match(move.content[0].text, /^Move successful/);

      // White still has legal moves in this position, but the draw ended the game.
      const rejected = await rpc(3, 'tools/call', { name: 'make_move', arguments: { move: 'e4' } });
      assert.equal(rejected.isError, true);
      assert.equal(rejected.content[0].text, 'No game is active.');
    },
    'Game over. Draw.',
    '1/2-1/2',
  );
});

test('the UCI move path records checkmate', { timeout: 8000, skip: process.platform === 'win32' }, async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'b2b-chess-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(path.join(cwd, 'bots'));
  await writeFile(
    path.join(cwd, 'bots', 'test-engine'),
    `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const moves = ['e7e5', 'd8h4'];
createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.startsWith('go ')) console.log('bestmove ' + moves.shift());
});
`,
    { mode: 0o700 },
  );

  const { socket } = await launch(t, cwd);
  await startGame(t, socket, { kind: 'engine', bot: 'test-engine' });
  const whiteTurn = waitFor(t, socket, 'gameStatus', (status) => status === 'White human to move');
  socket.emit('makeMove', 'f3');
  await whiteTurn;
  await assertGameOver(
    t,
    socket,
    async () => {
      const finished = waitFor(t, socket, 'boardState', (_fen, gameOver) => gameOver);
      socket.emit('makeMove', 'g4');
      await finished;
    },
    'Game over. Black wins by checkmate.',
    '0-1',
    ['Black bot thinking...'],
  );
});
