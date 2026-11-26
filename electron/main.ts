import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, session } from 'electron';
import { startServer, type RunningServer } from '../server.ts';

let runningServer: RunningServer | null = null;
let mainWindow: BrowserWindow | null = null;

function parseEnvFile(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;

  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = normalized.slice(0, eqIdx).trim();
    let value = normalized.slice(eqIdx + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (key && !process.env[key]) {
      process.env[key] = value;
    }
  }
  return true;
}

function loadEnvLocations(): string[] {
  const candidates = [
    path.join(process.cwd(), '.env'),
    path.join(app.getAppPath(), '.env'),
    path.join(path.dirname(app.getPath('exe')), '.env'),
    path.join(app.getPath('userData'), '.env'),
  ];

  const uniqueCandidates = [...new Set(candidates)];
  for (const candidate of uniqueCandidates) {
    parseEnvFile(candidate);
  }
  return uniqueCandidates;
}

function configureMediaPermissions(): void {
  const allowedPermissions = new Set(['media', 'audioCapture']);

  session.defaultSession.setPermissionCheckHandler(
    (_webContents, permission) => allowedPermissions.has(permission),
  );

  session.defaultSession.setPermissionRequestHandler(
    (_webContents, permission, callback) => {
      callback(allowedPermissions.has(permission));
    },
  );
}

async function createMainWindow(): Promise<void> {
  const searchedEnvPaths = loadEnvLocations();

  if (!process.env.GEMINI_API_KEY) {
    dialog.showErrorBox(
      'GEMINI_API_KEY fehlt',
      [
        'Kein GEMINI_API_KEY gefunden.',
        '',
        'Erstelle eine .env-Datei mit:',
        'GEMINI_API_KEY=dein_api_key',
        '',
        'Geprüfte Speicherorte:',
        ...searchedEnvPaths,
      ].join('\n'),
    );
    app.quit();
    return;
  }

  configureMediaPermissions();

  const distDir = path.join(app.getAppPath(), 'dist');
  runningServer = await startServer({
    port: 0,
    host: '127.0.0.1',
    distDir,
  });

  mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 640,
    minHeight: 520,
    title: 'Hacking Girlfriend',
    backgroundColor: '#05050a',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(`http://127.0.0.1:${runningServer.port}`);
}

app.whenReady().then(() => {
  createMainWindow().catch((err) => {
    console.error('Failed to start Electron app:', err);
    dialog.showErrorBox(
      'Startfehler',
      err instanceof Error ? err.message : String(err),
    );
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  if (runningServer) {
    runningServer.close().catch(() => {});
    runningServer = null;
  }
});
