#!/bin/bash
cd /data/.openclaw/workspace/command-center
export PORT=3333
export HOST=0.0.0.0
exec node lib/server.js
