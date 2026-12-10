import axios from 'axios';

// Route OpenRouter requests from the server and its AI child to the test HTTP provider.
const httpAdapter = axios.getAdapter('http');
axios.defaults.adapter = (config) => {
  if (config.url === 'https://openrouter.ai/api/v1/chat/completions') {
    config.url = new URL(config.url).pathname;
    config.baseURL = process.env.OLLAMA_URL;
  }
  return httpAdapter(config);
};
