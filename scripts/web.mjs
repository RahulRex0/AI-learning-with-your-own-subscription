import { spawn } from 'node:child_process'
import { loadEnvFile } from 'node:process'

try { loadEnvFile('.env') } catch (error) { if (error.code !== 'ENOENT') throw error }
const mode = process.argv[2]
if (mode !== 'dev' && mode !== 'start') throw new Error('Choose dev or start.')
const child = spawn(process.execPath, [
  'node_modules/next/dist/bin/next', mode,
  '--hostname', process.env.WEB_HOST || '127.0.0.1',
  '--port', process.env.WEB_PORT || '5173',
], { stdio: 'inherit' })
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
child.on('error', error => { throw error })
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1) })
