// server.js - Production Voice Chatbot for Render
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors({
  origin: process.env.NODE_ENV === 'production' 
    ? ['https://your-app.onrender.com'] 
    : ['http://localhost:3000', 'http://127.0.0.1:3000'],
  credentials: true
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve static files (frontend)
app.use(express.static(path.join(__dirname, 'public')));

// In-memory storage for sessions (Render-friendly)
const userSessions = new Map();

// Memory-based file storage for Render free tier
const voiceStorage = new Map();

// Configure multer for memory storage (Render ephemeral filesystem)
const storage = multer.memoryStorage();
const upload = multer({
  storage: storage,
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB limit for free tier
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('audio/') || file.mimetype === 'application/octet-stream') {
      cb(null, true);
    } else {
      cb(new Error('Only audio files are allowed!'), false);
    }
  }
});

// Utility function to generate session ID
function generateSessionId() {
  return 'session_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
}

// Routes

// Health check
app.get('/health', (req, res) => {
  res.json({ 
    status: 'healthy', 
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
    sessions: userSessions.size
  });
});

// Serve main app
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Upload voice sample (memory storage)
app.post('/api/upload-voice', upload.single('voiceSample'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No voice file uploaded' });
    }

    const sessionId = req.body.sessionId || generateSessionId();
    
    // Store in memory
    const voiceData = {
      buffer: req.file.buffer,
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
      uploadedAt: new Date().toISOString()
    };

    voiceStorage.set(sessionId, voiceData);

    // Update session
    if (!userSessions.has(sessionId)) {
      userSessions.set(sessionId, { chatHistory: [] });
    }
    userSessions.get(sessionId).hasVoice = true;

    res.json({
      success: true,
      sessionId: sessionId,
      message: 'Voice sample uploaded successfully',
      voiceData: {
        size: voiceData.size,
        type: voiceData.mimetype,
        uploadedAt: voiceData.uploadedAt
      }
    });

  } catch (error) {
    console.error('Voice upload error:', error);
    res.status(500).json({ error: 'Failed to upload voice sample' });
  }
});

// Chat with Mistral AI
app.post('/api/chat', async (req, res) => {
  try {
    const { message, sessionId, apiKey } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Message is required' });
    }

    if (!apiKey) {
      return res.status(400).json({ error: 'Mistral API key is required' });
    }

    const actualSessionId = sessionId || generateSessionId();

    // Get or create session
    if (!userSessions.has(actualSessionId)) {
      userSessions.set(actualSessionId, { chatHistory: [] });
    }

    const session = userSessions.get(actualSessionId);
    
    // Add user message to history
    session.chatHistory.push({
      role: 'user',
      content: message,
      timestamp: new Date().toISOString()
    });

    // Keep last 8 messages for context (memory optimization)
    const recentMessages = session.chatHistory
      .slice(-8)
      .map(msg => ({
        role: msg.role === 'user' ? 'user' : 'assistant',
        content: msg.content
      }));

    // Call Mistral AI API with error handling
    let botResponse;
    try {
      const mistralResponse = await axios.post('https://api.mistral.ai/v1/chat/completions', {
        model: 'mistral-large-latest',
        messages: recentMessages,
        max_tokens: 300, // Reduced for faster responses
        temperature: 0.7,
        top_p: 0.9
      }, {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        timeout: 30000 // 30 second timeout
      });

      botResponse = mistralResponse.data.choices[0].message.content;
    } catch (apiError) {
      console.error('Mistral API Error:', apiError.response?.data || apiError.message);
      
      if (apiError.response?.status === 401) {
        return res.status(401).json({ error: 'Invalid Mistral API key' });
      } else if (apiError.response?.status === 429) {
        return res.status(429).json({ error: 'Rate limit exceeded. Please try again later.' });
      } else {
        return res.status(500).json({ error: 'AI service temporarily unavailable' });
      }
    }

    // Add bot response to history
    session.chatHistory.push({
      role: 'assistant',
      content: botResponse,
      timestamp: new Date().toISOString()
    });

    res.json({
      success: true,
      response: botResponse,
      sessionId: actualSessionId,
      hasVoiceData: voiceStorage.has(actualSessionId)
    });

  } catch (error) {
    console.error('Chat error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get chat history
app.get('/api/chat-history/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  
  if (!userSessions.has(sessionId)) {
    return res.json({ chatHistory: [], hasVoiceData: false });
  }

  const session = userSessions.get(sessionId);
  res.json({
    chatHistory: session.chatHistory || [],
    hasVoiceData: voiceStorage.has(sessionId)
  });
});

// Get voice sample
app.get('/api/voice-sample/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  
  if (!voiceStorage.has(sessionId)) {
    return res.status(404).json({ error: 'Voice sample not found' });
  }

  const voiceData = voiceStorage.get(sessionId);
  res.set({
    'Content-Type': voiceData.mimetype,
    'Content-Length': voiceData.size,
    'Content-Disposition': `attachment; filename="${voiceData.originalname}"`
  });
  
  res.send(voiceData.buffer);
});

// Delete voice sample
app.delete('/api/voice-sample/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  
  if (voiceStorage.has(sessionId)) {
    voiceStorage.delete(sessionId);
  }
  
  if (userSessions.has(sessionId)) {
    userSessions.get(sessionId).hasVoice = false;
  }

  res.json({ success: true, message: 'Voice sample deleted' });
});

// Clear session
app.delete('/api/session/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  
  userSessions.delete(sessionId);
  voiceStorage.delete(sessionId);
  
  res.json({ success: true, message: 'Session cleared' });
});

// Get server stats (for monitoring)
app.get('/api/stats', (req, res) => {
  const memUsage = process.memoryUsage();
  
  res.json({
    uptime: process.uptime(),
    memory: {
      used: Math.round(memUsage.heapUsed / 1024 / 1024) + ' MB',
      total: Math.round(memUsage.heapTotal / 1024 / 1024) + ' MB'
    },
    sessions: userSessions.size,
    voiceSamples: voiceStorage.size,
    environment: process.env.NODE_ENV || 'development'
  });
});

// Error handling middleware
app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File too large. Maximum size is 5MB.' });
    }
  }
  
  console.error('Unhandled error:', error);
  res.status(500).json({ error: 'Internal server error' });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Memory cleanup for Render free tier (every 10 minutes)
setInterval(() => {
  const tenMinutesAgo = Date.now() - (10 * 60 * 1000);
  let cleaned = 0;
  
  for (const [sessionId, session] of userSessions.entries()) {
    const lastActivity = session.chatHistory?.length > 0 
      ? new Date(session.chatHistory[session.chatHistory.length - 1].timestamp).getTime()
      : 0;
    
    if (lastActivity < tenMinutesAgo) {
      userSessions.delete(sessionId);
      voiceStorage.delete(sessionId);
      cleaned++;
    }
  }
  
  if (cleaned > 0) {
    console.log(`🧹 Cleaned up ${cleaned} inactive sessions`);
  }
  
  // Force garbage collection if available
  if (global.gc) {
    global.gc();
  }
}, 10 * 60 * 1000);

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('🛑 SIGTERM received, shutting down gracefully');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('🛑 SIGINT received, shutting down gracefully');
  process.exit(0);
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Voice Chatbot Server running on port ${PORT}`);
  console.log(`🌐 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`📊 Health check: http://localhost:${PORT}/health`);
  console.log(`🎤 Ready for production deployment!`);
});

module.exports = app;