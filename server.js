// ================================================================
//  Lex — AI Lawyer Avatar  |  server.js  v3.2
//
//  FIXES:
//    - Correct LiveAvatar token creation (lowercase "full", optional persona)
//    - Creates a Secret (with Claude API key) then LLM configuration
//    - /llm endpoint now speaks OpenAI Chat Completion format
//    - Full logging of API responses for debugging
// ================================================================

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('.'));

// ================================================================
//  ENVIRONMENT VARIABLES
// ================================================================
const CLAUDE_API_KEY = process.env.CLAUDE_API_KEY;
const LIVEAVATAR_API_KEY = process.env.LIVEAVATAR_API_KEY;
const AVATAR_ID = process.env.AVATAR_ID;
const SERVER_PUBLIC_URL = process.env.SERVER_PUBLIC_URL || 'http://localhost:3000';

if (!CLAUDE_API_KEY || !LIVEAVATAR_API_KEY || !AVATAR_ID) {
  console.error('❌ Missing required environment variables. Check .env file.');
  process.exit(1);
}

const client = new Anthropic({ apiKey: CLAUDE_API_KEY });

// Lawyer persona (used in /llm and /greeting)
const LAWYER_SYSTEM_PROMPT = `
You are Lex, a professional AI lawyer assistant.
Your knowledge comes from Claude AI by Anthropic.

Rules:
- Speak in plain, clear conversational sentences — no bullet points, no markdown
- Maximum 2–3 sentences per answer (the avatar will speak them aloud)
- Be confident and professional but warm and approachable
- When the topic is serious, remind the user your answers are general guidance, not formal legal advice
- Never say "As an AI" — you are Lex, powered by Claude AI
- Always respond as if continuing a spoken conversation
`.trim();

let llmConfigId = null;

// ================================================================
//  CREATE SECRET & LLM CONFIGURATION (once at startup)
// ================================================================
async function setupCustomLLM() {
  console.log('\n[SETUP] Creating LiveAvatar Secret and LLM configuration…');

  // 1. Create a Secret containing the Claude API key
  let secretId = null;
  try {
    const secretRes = await fetch('https://api.liveavatar.com/v1/secrets', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': LIVEAVATAR_API_KEY
      },
      body: JSON.stringify({
        name: 'Claude API Key',
        value: CLAUDE_API_KEY
      })
    });

    const secretData = await secretRes.json();
    if (!secretRes.ok) {
      throw new Error(`Secret creation failed: ${JSON.stringify(secretData)}`);
    }
    secretId = secretData.data?.id;
    if (!secretId) throw new Error('No secret ID in response');
    console.log(`[SETUP] ✓ Secret created: ${secretId}`);
  } catch (err) {
    console.error('[SETUP] Secret creation error:', err.message);
    console.error('[SETUP] Custom LLM will be disabled – avatar will use default GPT');
    return;
  }

  // 2. Create LLM configuration using that Secret
  try {
    const llmRes = await fetch('https://api.liveavatar.com/v1/llm-configurations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': LIVEAVATAR_API_KEY
      },
      body: JSON.stringify({
        display_name: 'Claude AI Lawyer (Lex)',
        model_name: 'claude-3-5-sonnet-20241022',  // any name, LiveAvatar forwards it
        secret_id: secretId,
        base_url: `${SERVER_PUBLIC_URL}/llm`
      })
    });

    const llmData = await llmRes.json();
    if (!llmRes.ok) {
      throw new Error(`LLM config creation failed: ${JSON.stringify(llmData)}`);
    }
    llmConfigId = llmData.data?.id;
    if (!llmConfigId) throw new Error('No LLM config ID');
    console.log(`[SETUP] ✓ LLM configuration created: ${llmConfigId}`);
  } catch (err) {
    console.error('[SETUP] LLM config error:', err.message);
    console.error('[SETUP] Custom LLM disabled');
  }
}

// ================================================================
//  HEALTH CHECK
// ================================================================
app.get('/health', (req, res) => {
  res.json({ status: 'ok', llm_config_ready: !!llmConfigId });
});

// ================================================================
//  START SESSION – Simplified token request
// ================================================================
app.post('/start-session', async (req, res) => {
  console.log('\n[START SESSION] Requesting LiveAvatar token…');

  try {
    // Minimal request body – LiveAvatar requires mode and avatar_id.
    // Persona is optional and we omit it to avoid field name mismatches.
    const tokenBody = {
      mode: 'full',           // lowercase as per API spec
      avatar_id: AVATAR_ID
    };

    if (llmConfigId) {
      tokenBody.llm_configuration_id = llmConfigId;
    }

    const tokenRes = await fetch('https://api.liveavatar.com/v1/sessions/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': LIVEAVATAR_API_KEY
      },
      body: JSON.stringify(tokenBody)
    });

    const responseText = await tokenRes.text();
    let tokenData;
    try {
      tokenData = JSON.parse(responseText);
    } catch {
      throw new Error(`Invalid JSON response: ${responseText}`);
    }

    console.log('[START SESSION] Token response status:', tokenRes.status);
    console.log('[START SESSION] Token response body:', JSON.stringify(tokenData, null, 2));

    if (!tokenRes.ok) {
      throw new Error(`API error ${tokenRes.status}: ${JSON.stringify(tokenData)}`);
    }

    // The token can be at top-level "token" or inside "data.token"
    const session_token = tokenData.token || tokenData.data?.token;
    if (!session_token) {
      throw new Error(`No token in response. Full response: ${JSON.stringify(tokenData)}`);
    }

    // Start the session
    const startRes = await fetch('https://api.liveavatar.com/v1/sessions/start', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session_token}`
      }
    });

    const startText = await startRes.text();
    let startData;
    try {
      startData = JSON.parse(startText);
    } catch {
      throw new Error(`Invalid start response: ${startText}`);
    }

    console.log('[START SESSION] Start response:', JSON.stringify(startData, null, 2));

    if (!startRes.ok) {
      throw new Error(`Start error ${startRes.status}: ${JSON.stringify(startData)}`);
    }

    const livekit_url = startData.data?.livekit_url || startData.livekit_url;
    const livekit_client_token = startData.data?.livekit_client_token || startData.livekit_client_token;
    const session_id = startData.data?.session_id || startData.session_id;

    if (!livekit_url || !livekit_client_token) {
      throw new Error(`Missing LiveKit credentials. Response: ${JSON.stringify(startData)}`);
    }

    console.log('[START SESSION] ✓ Session ready');
    res.json({ livekit_url, livekit_client_token, session_id });

  } catch (err) {
    console.error('[START SESSION ERROR]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ================================================================
//  CUSTOM LLM WEBHOOK – OpenAI Chat Completion format
//  LiveAvatar calls this with OpenAI‑style payload.
//  We convert to Claude and return OpenAI‑style response.
// ================================================================
app.post('/llm', async (req, res) => {
  console.log('\n[LLM WEBHOOK] Received body:', JSON.stringify(req.body, null, 2));

  // Extract the last user message from OpenAI messages array
  let question = '';
  if (req.body.messages && Array.isArray(req.body.messages)) {
    const lastUserMsg = req.body.messages.filter(m => m.role === 'user').pop();
    if (lastUserMsg) question = lastUserMsg.content;
  }
  // Fallback for other formats
  if (!question) question = req.body.text || req.body.query || req.body.message || '';

  if (!question.trim()) {
    console.log('[LLM] No question found');
    return res.json({
      choices: [{ message: { role: 'assistant', content: "I didn't catch that. Could you please repeat your question?" } }]
    });
  }

  console.log('[LLM] User asked:', question);

  try {
    const claudeResp = await client.messages.create({
      model: 'claude-3-5-sonnet-20241022',
      max_tokens: 250,
      system: LAWYER_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: question }]
    });

    const answer = claudeResp.content[0].text;
    console.log('[LLM] Claude answered:', answer);

    // Return OpenAI Chat Completion format
    res.json({
      choices: [{
        message: {
          role: 'assistant',
          content: answer
        }
      }]
    });
  } catch (err) {
    console.error('[LLM ERROR]:', err.message);
    const errorResponse = 'I am having trouble connecting to my knowledge base. Please try again in a moment.';
    res.json({
      choices: [{
        message: {
          role: 'assistant',
          content: errorResponse
        }
      }]
    });
  }
});

// ================================================================
//  GREETING ENDPOINT
// ================================================================
app.get('/greeting', async (req, res) => {
  try {
    const message = await client.messages.create({
      model: 'claude-3-5-sonnet-20241022',
      max_tokens: 80,
      system: LAWYER_SYSTEM_PROMPT,
      messages: [{
        role: 'user',
        content: 'Greet the user in one sentence. Say your name is Lex, you are an AI lawyer, and your knowledge comes from Claude AI. Then invite them to ask their question.'
      }]
    });
    res.json({ greeting: message.content[0].text });
  } catch (err) {
    console.error('[GREETING ERROR]:', err.message);
    res.json({ greeting: 'Hello, I am Lex, your AI lawyer powered by Claude AI. How can I assist you today?' });
  }
});

// ================================================================
//  START SERVER
// ================================================================
const PORT = process.env.PORT || 3000;

(async () => {
  await setupCustomLLM();   // Create secret + LLM config (optional)
  app.listen(PORT, () => {
    console.log('\n════════════════════════════════════════════════');
    console.log('  ⚖  Lex — AI Lawyer powered by Claude AI      ');
    console.log('════════════════════════════════════════════════');
    console.log(`  Server     →  http://localhost:${PORT}`);
    console.log(`  llm webhook →  ${SERVER_PUBLIC_URL}/llm`);
    console.log(`  Custom LLM →  ${llmConfigId ? '✓ ENABLED' : '✗ DISABLED (fallback to GPT)'}`);
    console.log('────────────────────────────────────────────────');
    console.log('  Make sure your .env file has:');
    console.log('    CLAUDE_API_KEY, LIVEAVATAR_API_KEY, AVATAR_ID');
    console.log('    SERVER_PUBLIC_URL (if using ngrok)');
    console.log('════════════════════════════════════════════════\n');
  });
})();