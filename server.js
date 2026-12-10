require('dotenv').config();
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = process.env.PORT || 3000;
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_BASE_URL = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const AI_MODEL = process.env.AI_MODEL || 'gpt-4o-mini';
const DEMO_MODE = process.env.DEMO_MODE === 'true' || !AI_API_KEY;

// Security headers (allow Google Fonts for Arabic/English typography)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'"]
      }
    }
  })
);

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Rate limiting on API routes to prevent abuse
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // 30 requests per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment.' }
});

app.use('/api/', apiLimiter);

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    demoMode: DEMO_MODE,
    model: DEMO_MODE ? 'demo-mode' : AI_MODEL
  });
});

// Streaming Chat Endpoint
app.post('/api/chat', async (req, res) => {
  try {
    const { messages, language = 'en' } = req.body;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Invalid messages payload.' });
    }

    // Sanitize & trim conversation history sent to AI (last 20 turns)
    const sanitizedMessages = messages
      .slice(-20)
      .filter(
        (m) =>
          m &&
          (m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string' &&
          m.content.trim().length > 0
      )
      .map((m) => ({
        role: m.role,
        content: m.content.slice(0, 8000)
      }));

    if (sanitizedMessages.length === 0) {
      return res.status(400).json({ error: 'No valid messages provided.' });
    }

    const systemPrompt = {
      role: 'system',
      content:
        language === 'ar'
          ? 'أنت KENAN AI، مساعد ذكاء اصطناعي احترافي، ذكي، ودقيق. أجب باللغة العربية بأسلوب واضح ومنظم، أو بلغة المستخدم إذا كتب بلغة أخرى.'
          : 'You are KENAN AI, an intelligent, refined, and helpful AI assistant. Respond clearly and concisely in the user’s language.'
    };

    // Set up Server-Sent Events (SSE) headers
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    // Demo fallback if no API key is configured yet
    if (DEMO_MODE) {
      const lastUserMsg = sanitizedMessages[sanitizedMessages.length - 1].content;
      const demoText =
        language === 'ar'
          ? `أهلاً بك في **KENAN AI** (وضع العرض التجريبي).\n\nلقد استلمت رسالتك: "${lastUserMsg}"\n\nلتفعيل الذكاء الاصطناعي الحقيقي، أضف مفتاح \`AI_API_KEY\` في ملف \`.env\` وأعد تشغيل الخادم.`
          : `Welcome to **KENAN AI** (Demo Mode).\n\nI received your message: "${lastUserMsg}"\n\nTo connect the live AI model, add your \`AI_API_KEY\` inside the \`.env\` file and restart the server.`;

      const tokens = demoText.split(/(\s+)/);
      for (const token of tokens) {
        if (res.writableEnded) break;
        res.write(`data: ${JSON.stringify({ content: token })}\n\n`);
        await new Promise((r) => setTimeout(r, 30));
      }
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    // Abort upstream fetch if client disconnects
    const controller = new AbortController();
    req.on('close', () => controller.abort());

    const upstreamRes = await fetch(`${AI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AI_API_KEY}`
      },
      body: JSON.stringify({
        model: AI_MODEL,
        messages: [systemPrompt, ...sanitizedMessages],
        stream: true,
        temperature: 0.7
      }),
      signal: controller.signal
    });

    if (!upstreamRes.ok) {
      const errText = await upstreamRes.text();
      console.error('Upstream AI Error:', upstreamRes.status, errText);
      res.write(`data: ${JSON.stringify({ error: 'AI service returned an error.' })}\n\n`);
      return res.end();
    }

    const reader = upstreamRes.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;

        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') {
          res.write('data: [DONE]\n\n');
          return res.end();
        }

        try {
          const parsed = JSON.parse(payload);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            res.write(`data: ${JSON.stringify({ content: delta })}\n\n`);
          }
        } catch {
          // Ignore malformed partial chunks
        }
      }
    }

    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error('Server error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error' });
    } else {
      res.write(`data: ${JSON.stringify({ error: 'Connection interrupted.' })}\n\n`);
      res.end();
    }
  }
});

// Fallback to index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`KENAN AI running at http://localhost:${PORT}`);
  if (DEMO_MODE) {
    console.log('Running in DEMO_MODE (set AI_API_KEY in .env to enable live AI).');
  }
});