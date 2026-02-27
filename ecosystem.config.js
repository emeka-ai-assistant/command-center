module.exports = {
  apps: [{
    name: 'command-center',
    script: './lib/server.js',
    cwd: '/data/.openclaw/workspace/command-center',
    env: {
      PORT: 3333,
      HOST: '0.0.0.0',
      OPENCLAW_DIR: '/data/.openclaw',
    },
    restart_delay: 3000,
    max_restarts: 10,
    autorestart: true,
    watch: false,
    log_date_format: 'YYYY-MM-DD HH:mm:ss',
  }]
};
