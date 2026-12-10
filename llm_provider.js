import axios from 'axios';
import 'dotenv/config';

export function resolveModel(provider, model) {
  return model || (provider === 'ollama' ? process.env.OLLAMA_MODEL : process.env.OPENROUTER_MODEL);
}

export async function requestLLM({ prompt, provider, model, signal, timeout }) {
  const { OLLAMA_URL = 'http://localhost:11434', OPENROUTER_API_KEY } = process.env;

  if (provider === 'ollama') {
    if (!model) {
      throw new Error('Missing Ollama model. Select a model in the UI or set OLLAMA_MODEL.');
    }

    const response = await axios.post(`${OLLAMA_URL}/api/generate`, { model, prompt, stream: false, think: false }, { signal, timeout });
    return response.data.response.trim();
  }

  if (provider === 'openrouter') {
    if (!OPENROUTER_API_KEY) {
      throw new Error('Missing OPENROUTER_API_KEY for OpenRouter provider.');
    }
    if (!model) {
      throw new Error('Missing OpenRouter model. Select a model in the UI or set OPENROUTER_MODEL.');
    }

    const response = await axios.post(
      'https://openrouter.ai/api/v1/chat/completions',
      {
        model,
        messages: [{ role: 'user', content: prompt }],
      },
      {
        signal,
        timeout,
        headers: {
          Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        },
      },
    );
    return response.data.choices[0].message.content.trim();
  }

  throw new Error(`Invalid provider: ${provider}`);
}
