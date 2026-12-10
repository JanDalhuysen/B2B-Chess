import { io } from 'socket.io-client';
import { Chess } from 'chess.js';
import { requestLLM, resolveModel } from './llm_provider.js';

const SERVER_URL = `http://localhost:${process.env.PORT || 3000}`;
const chess = new Chess();

async function main() {
  const playerColor = process.argv[2];
  const providerArg = process.argv[3];
  const modelArg = process.argv[4];

  if (!playerColor || !['w', 'b'].includes(playerColor)) {
    console.error('Usage: node mcp_client.js <w|b> <ollama|openrouter> [model_name]');
    process.exit(1);
  }

  if (!providerArg || !['ollama', 'openrouter'].includes(providerArg)) {
    console.error('Provider is required and must be "ollama" or "openrouter".');
    process.exit(1);
  }

  const provider = providerArg;
  const model = resolveModel(provider, modelArg);

  console.log(`MCP client playing as ${playerColor === 'w' ? 'White' : 'Black'}`);
  console.log(`Provider: ${provider}, model: ${model || 'none'}`);
  console.log('Connecting to server...');

  const socket = io(SERVER_URL);

  socket.on('connect', () => {
    console.log('Connected to server.');
  });

  socket.on('boardState', (fen, gameOver) => {
    chess.load(fen);
    console.log(`Board updated: ${fen}`);

    // Check if it's this player's turn
    if (!gameOver && chess.turn() === playerColor) {
      makeMove();
    }
  });

  socket.on('gameStatus', (status) => {
    console.log(`Game status: ${status}`);
  });

  socket.on('disconnect', () => {
    console.log('Disconnected from server.');
  });

  async function makeMove() {
    const legalMoves = chess.moves();

    if (legalMoves.length === 0) {
      console.log('No legal moves available.');
      return;
    }

    const prompt = `
      You are a chess grandmaster. It is your turn to move.
      The current board state in FEN is: ${chess.fen()}
      The legal moves are: ${legalMoves.join(', ')}
      Your response must be a single move in algebraic notation from the list of legal moves.
      Only respond with the move, nothing else.
    `;

    let move;
    let validMove = false;
    let attempts = 0;
    const maxAttempts = 5;

    while (!validMove && attempts < maxAttempts) {
      move = await requestLLM({ prompt, provider, model });
      move = move.trim();
      console.log(`LLM suggested move: ${move}`);

      if (legalMoves.includes(move)) {
        validMove = true;
      } else {
        attempts++;
        console.log(`Invalid move received from LLM: ${move}. Retrying... (${attempts}/${maxAttempts})`);
      }
    }

    if (validMove) {
      console.log(`Making move: ${move}`);
      socket.emit('makeMove', move);
    } else {
      console.error('Failed to get valid move from LLM after max attempts. Making random move.');
      const randomMove = legalMoves[Math.floor(Math.random() * legalMoves.length)];
      console.log(`Making random move: ${randomMove}`);
      socket.emit('makeMove', randomMove);
    }
  }
}

main().catch(console.error);
