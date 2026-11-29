'use strict';

const env = require('../server/config/env');
const { createApp } = require('../server/app');
const { connectDB, isDBConnected } = require('../server/config/database');
const { bootstrapAdminIfNeeded } = require('../server/services/adminAuthService');

const app = createApp();
let bootstrapPromise = null;

async function ensureInitialized() {
  if (!isDBConnected()) {
    await connectDB({ exitOnError: false, maxRetries: 2, timeoutMS: 8000 });
  }
  if (!bootstrapPromise) {
    bootstrapPromise = bootstrapAdminIfNeeded().catch((err) => {
      bootstrapPromise = null;
      console.warn('[BOOTSTRAP WARNING] Could not auto-bootstrap administrator:', err.message);
    });
  }
  await bootstrapPromise;
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

module.exports = async function handler(req, res) {
  if (env.CONFIG_ERROR) {
    return sendJson(res, 500, {
      success: false,
      error: {
        code: 'CONFIG_ERROR',
        message: env.CONFIG_ERROR,
      },
    });
  }

  const reqPath = (req.url || '').split('?')[0];
  const isHealthCheck = reqPath === '/health' || reqPath === '/api/health';

  try {
    await ensureInitialized();
  } catch (err) {
    if (!isHealthCheck) {
      return sendJson(res, 503, {
        success: false,
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: err.message || 'Database connection failed.',
        },
      });
    }
  }

  return app(req, res);
};
