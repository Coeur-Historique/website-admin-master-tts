#!/usr/bin/env node
// scripts/generate-internal.mjs
// Audio INTERNE (ajout du 10/12/2026, demande de Laurent) : meme moteur et meme voix que les
// episodes publics (Google Cloud TTS, Chirp3-HD), mais rien n'est publie.
//   - Le texte source est lu dans un dossier Google Drive prive (jamais depose dans ce depot,
//     qui est public).
//   - Le MP3 est depose dans ce meme dossier Drive (jamais dans audio/, jamais dans feed.xml).
//   - Seul usage/<AAAA-MM>.json est mis a jour (titre + nombre de caracteres), pour que le
//     plafond mensuel de 1M caracteres reste juste.
// Le texte n'est jamais ecrit dans les journaux (ce depot et ses executions Actions sont publics).
//
// Prerequis : le compte de service de GOOGLE_TTS_SA_KEY_B64 doit etre membre du dossier Drive
// (ou du drive partage) avec un role permettant d'ajouter des fichiers (Gestionnaire de contenu).
//
// Usage :
//   node scripts/generate-internal.mjs \
//     --title "Onboarding GRPSLN" \
//     --drive-file-id <id du fichier texte/Markdown ou Google Doc source> \
//     --drive-folder-id <id du dossier Drive de destination> \
//     [--voice fr-FR-Chirp3-HD-Aoede] [--filename "Onboarding GRPSLN.mp3"]

import { stat, readFile, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { uuidv7 } from './lib/uuid.mjs';
import { getAccessToken } from './lib/google-auth.mjs';
import { markdownToNarration, chunkText } from './lib/text.mjs';
import { checkBudget, recordUsage } from './lib/usage.mjs';
import { synthesizeSegment, concatMp3Buffers, DEFAULT_VOICE } from './lib/tts.mjs';

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/drive',
].join(' ');
const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      out[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }
  return out;
}

async function readDriveText(token, fileId) {
  const auth = { Authorization: `Bearer ${token}` };
  const metaRes = await fetch(`${DRIVE}/files/${fileId}?fields=mimeType,name&supportsAllDrives=true`, { headers: auth });
  if (!metaRes.ok) {
    throw new Error(
      `Fichier source Drive inaccessible (${metaRes.status}). Le compte de service est-il bien ` +
      `membre du dossier ou du drive partage ?`
    );
  }
  const meta = await metaRes.json();
  const url = meta.mimeType === 'application/vnd.google-apps.document'
    ? `${DRIVE}/files/${fileId}/export?mimeType=text/plain`
    : `${DRIVE}/files/${fileId}?alt=media&supportsAllDrives=true`;
  const res = await fetch(url, { headers: auth });
  if (!res.ok) throw new Error(`Lecture du fichier source Drive impossible (${res.status}).`);
  return res.text();
}

async function uploadToDrive(token, folderId, filename, filePath) {
  const data = await readFile(filePath);
  const boundary = `mastertts${Date.now()}`;
  const metadata = JSON.stringify({ name: filename, parents: [folderId], mimeType: 'audio/mpeg' });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: audio/mpeg\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const res = await fetch(`${UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) {
    throw new Error(
      `Depot du MP3 dans le dossier Drive impossible (${res.status}). Le compte de service doit ` +
      `pouvoir ajouter des fichiers dans ce dossier (role Gestionnaire de contenu).`
    );
  }
  return res.json();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const missing = ['title', 'drive-file-id', 'drive-folder-id'].filter((k) => !args[k]);
  if (missing.length) {
    console.error(`Arguments manquants : ${missing.map((m) => `--${m}`).join(', ')}`);
    process.exit(1);
  }
  const voice = args.voice
    ? { languageCode: args.language || args.voice.split('-').slice(0, 2).join('-'), name: args.voice }
    : DEFAULT_VOICE;

  const { accessToken, projectId } = await getAccessToken(SCOPES);

  const raw = await readDriveText(accessToken, args['drive-file-id']);
  const narration = markdownToNarration(raw);
  if (!narration) {
    console.error('Aucun texte exploitable dans le fichier source.');
    process.exit(1);
  }
  const characters = narration.length;

  const { ok, remaining } = await checkBudget(REPO_ROOT, characters);
  if (!ok) {
    console.error(`Refuse : ${characters} caracteres demandes, ${remaining} restants ce mois-ci (plafond 1M).`);
    process.exit(1);
  }

  const chunks = chunkText(narration);
  console.log(`Synthese de ${characters} caracteres en ${chunks.length} segment(s), voix ${voice.name}.`);
  const buffers = [];
  for (let i = 0; i < chunks.length; i++) {
    // Pas de texte dans les journaux : seulement l'avancement.
    console.log(`  segment ${i + 1}/${chunks.length}`);
    buffers.push(await synthesizeSegment(accessToken, projectId, chunks[i], voice));
  }

  const uuid = uuidv7();
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mastertts-'));
  const audioPath = path.join(tmp, `${uuid}.mp3`);
  await concatMp3Buffers(buffers, audioPath);
  const { size } = await stat(audioPath);

  const filename = args.filename || `${args.title}.mp3`;
  const uploaded = await uploadToDrive(accessToken, args['drive-folder-id'], filename, audioPath);

  await recordUsage(REPO_ROOT, { episodeUuid: uuid, title: `[interne] ${args.title}`, characters });

  console.log(`\nOK : MP3 interne (${size} octets) depose dans le dossier Drive, fichier ${uploaded.id}.`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
