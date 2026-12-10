import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { io } from 'socket.io-client';

const human = { kind: 'human' };
const ollama = { kind: 'ai', provider: 'ollama', model: 'selected-model' };
const openrouter = { kind: 'ai', provider: 'openrouter' };

async function listen(server) {
  server.listen(0);
  await once(server, 'listening');
  return server.address().port;
}

function until(socket, event, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`Timed out waiting for ${event}`));
    }, 4000);

    function listener(value) {
      if (!predicate(value)) return;
      clearTimeout(timer);
      socket.off(event, listener);
      resolve(value);
    }

    socket.on(event, listener);
  });
}

test('move commentary through the game server and AI player', { timeout: 30000 }, async (t) => {
  const requests = [];
  let holdFeedback = false;
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model, prompt, messages, think } = JSON.parse(body);
    const isOpenRouter = req.url === '/api/v1/chat/completions';
    const text = isOpenRouter ? messages[0].content : prompt;
    const type = text.startsWith('Evaluate') ? 'feedback' : text.startsWith('Explain') ? 'explanation' : 'selection';

    function respond(content, statusCode = 200) {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(isOpenRouter ? { choices: [{ message: { content } }] } : { response: content }));
    }

    requests.push({ type, model, text, think, path: req.url, authorization: req.headers.authorization, respond, res });
    if (type === 'feedback' && holdFeedback) return;

    if (type === 'selection') {
      const moves = text.match(/The legal moves are: (.+)/)[1].split(', ');
      respond(moves.includes('e5') ? 'e5' : moves[0]);
    } else {
      respond(type === 'feedback' ? 'Good: Your move contests the center.' : 'The move develops a piece or contests the center.');
    }
  });
  const mockPort = await listen(mock);
  const temporaryListener = createServer();
  const port = await listen(temporaryListener);
  await new Promise((resolve) => temporaryListener.close(resolve));
  const url = `http://localhost:${port}`;
  const server = spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env,
      NODE_OPTIONS: '--import ./test/fixtures/mock-openrouter.mjs',
      PORT: String(port),
      OLLAMA_URL: `http://localhost:${mockPort}`,
      OPENROUTER_API_KEY: 'test-key',
      OPENROUTER_MODEL: 'default-model',
    },
  });
  const exited = once(server, 'exit');
  let log = '';
  server.stdout.on('data', (data) => {
    log += data;
  });
  server.stderr.on('data', (data) => {
    log += data;
  });
  const socket = io(url, { autoConnect: false, reconnection: true });
  t.after(async () => {
    if (socket.connected) {
      const cleared = until(socket, 'clearMoveCommentary');
      socket.emit('resetGame');
      await cleared.catch(() => {});
    }
    socket.close();
    server.kill();
    await exited;
    server.stdout.destroy();
    server.stderr.destroy();
    mock.closeAllConnections();
    mock.close();
  });
  const connected = until(socket, 'connect').catch((error) => {
    t.diagnostic(log);
    throw error;
  });
  socket.connect();
  await connected;
  assert.match(await (await fetch(url)).text(), /id="evaluateHumanMoves"/);

  const comments = [];
  socket.on('moveCommentary', (message) => comments.push(message));

  async function start(white, black, commentary) {
    const cleared = until(socket, 'clearMoveCommentary');
    socket.emit('startGame', { white, black, commentary });
    await cleared;
  }

  async function reset() {
    const cleared = until(socket, 'clearMoveCommentary');
    socket.emit('resetGame');
    await cleared;
    requests.length = 0;
    comments.length = 0;
    holdFeedback = false;
  }

  async function whitePlays(move, pgnAfterReply) {
    const reply = until(socket, 'gamePgn', (pgn) => pgn.includes(pgnAfterReply)).catch((error) => {
      t.diagnostic(log);
      throw error;
    });
    socket.emit('makeMove', move);
    await reply;
  }

  await t.test('both options default off, only move selection calls the provider', async () => {
    await start(human, ollama);
    await whitePlays({ from: 'e2', to: 'e4' }, '1. e4 e5');
    assert.deepEqual(
      requests.map(({ type }) => type),
      ['selection'],
    );
    assert.deepEqual(comments, []);
    await reset();
  });

  await t.test('feedback only evaluates the human move and omits the LLM explanation request', async () => {
    await start(human, ollama, { evaluateHumanMoves: true });
    const feedback = until(socket, 'moveCommentary');
    await whitePlays('e4', '1. e4 e5');
    assert.deepEqual(await feedback, {
      moveNumber: 1,
      color: 'White',
      san: 'e4',
      isLLMMove: false,
      text: 'Good: Your move contests the center.',
    });
    assert.deepEqual(requests.map(({ type }) => type).sort(), ['feedback', 'selection']);
    const request = requests.find(({ type }) => type === 'feedback');
    assert.equal(request.model, 'selected-model');
    assert.equal(request.think, false);
    assert.match(request.text, /“Good:” or “Bad:”/);
    assert.match(request.text, /Do not discuss the LLM opponent’s intentions, plans, or future moves/);
    assert.match(request.text, /Position before the move \(FEN\): .* w KQkq - 0 1\nMove played: White e4\nPosition after the move \(FEN\): .* b KQkq - 0 1/);
    await reset();
  });

  await t.test('LLM explanations only, for an OpenRouter LLM playing White', async () => {
    const explanation = until(socket, 'moveCommentary');
    await start(openrouter, human, { explainLLMMoves: true });
    assert.deepEqual(await explanation, {
      moveNumber: 1,
      color: 'White',
      san: 'a3',
      isLLMMove: true,
      text: 'The move develops a piece or contests the center.',
    });
    const humanMove = until(socket, 'gamePgn', (pgn) => pgn.includes('a3 e5'));
    socket.emit('makeMove', 'e5');
    await humanMove;
    assert.deepEqual(
      requests.map(({ type }) => type),
      ['selection', 'explanation'],
    );
    for (const request of requests) {
      assert.equal(request.path, '/api/v1/chat/completions');
      assert.equal(request.model, 'default-model');
      assert.equal(request.authorization, 'Bearer test-key');
    }
    await reset();
  });

  await t.test('both options let play continue during slow and failed feedback', async () => {
    holdFeedback = true;
    await start(human, ollama, { evaluateHumanMoves: true, explainLLMMoves: true });
    const firstExplanation = until(socket, 'moveCommentary', ({ san }) => san === 'e5');
    await whitePlays('e4', '1. e4 e5');
    assert.equal((await firstExplanation).isLLMMove, true);
    assert.deepEqual(
      comments.map(({ san }) => san),
      ['e5'],
    );

    const firstFeedback = requests.find(({ type }) => type === 'feedback');
    const failureLogged = new Promise((resolve) => {
      function onData(data) {
        if (!data.includes('Move commentary failed')) return;
        server.stderr.off('data', onData);
        resolve();
      }
      server.stderr.on('data', onData);
    });
    firstFeedback.respond('', 500);
    await failureLogged;

    const secondExplanation = until(socket, 'moveCommentary', ({ moveNumber }) => moveNumber === 2);
    await whitePlays('Nf3', '2. Nf3 ');
    assert.equal((await secondExplanation).color, 'Black');
    const secondFeedback = requests.find(({ type, text }) => type === 'feedback' && text.includes('White Nf3'));
    const feedback = until(socket, 'moveCommentary', ({ san }) => san === 'Nf3');
    secondFeedback.respond('Good: It develops a knight.');
    assert.equal((await feedback).isLLMMove, false);
    assert.equal(requests.filter(({ type }) => type === 'feedback').length, 2);
    assert.equal(requests.filter(({ type }) => type === 'explanation').length, 2);
    await reset();
  });

  await t.test('reset cancels in-flight commentary and the next non-LLM game stays silent', async () => {
    holdFeedback = true;
    await start(human, ollama, { evaluateHumanMoves: true });
    await whitePlays('e4', '1. e4 e5');
    const oldRequest = requests.find(({ type }) => type === 'feedback');
    const aborted = once(oldRequest.res, 'close');
    await reset();
    await start(human, human, { evaluateHumanMoves: true, explainLLMMoves: true });
    await aborted;
    assert.equal(oldRequest.res.writableEnded, false);
    const blackToMove = until(socket, 'gameStatus', (status) => status === 'Black human to move');
    socket.emit('makeMove', 'e4');
    await blackToMove;
    assert.deepEqual(requests, []);
    assert.deepEqual(comments, []);
    await reset();
  });
});
