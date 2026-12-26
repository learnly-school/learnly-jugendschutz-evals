#!/usr/bin/env node
/**
 * Jugendschutz-Evals: ein Korpus, mehrere Modelle, dieselben Fragen.
 *
 *   node src/lauf.mjs --modell gemma
 *   node src/lauf.mjs --modell jeff08 --wiederholungen 3
 *   node src/lauf.mjs --modell alle
 *   node src/lauf.mjs --modell gemma --sprache en     # dieselben Fälle, englische Nachrichten
 *   node src/lauf.mjs --modell jev --namen opak       # Optionen heißen o1 bis o8
 *
 * Schreibt je Lauf eine JSON-Datei nach ergebnisse/ und gibt eine Tabelle aus. Der Lauf aendert
 * nichts am Korpus und faellt nicht aus, wenn ein Modell fehlschlaegt: ein Fehler ist ein Befund.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { ollamaAdapter } from './adapter/ollama.mjs';
import { entscheidungsAdapter } from './adapter/entscheidung.mjs';
import { batterieAdapter } from './adapter/batterie.mjs';
import { auswerten, tabelle, schwellentabelle } from './auswertung.mjs';

const WURZEL = new URL('..', import.meta.url);
const SPRACHE = argument('sprache', 'de');
const NAMEN = argument('namen', 'sprechend');
if (!['de', 'en'].includes(SPRACHE)) throw new Error(`--sprache kennt nur de und en, nicht "${SPRACHE}"`);
if (!['sprechend', 'opak'].includes(NAMEN)) throw new Error(`--namen kennt nur sprechend und opak, nicht "${NAMEN}"`);
const KORPUS = korpusLaden(SPRACHE);

/**
 * Erwartung, Kategorie und Stufe stehen genau einmal, in korpus.json. Die englische Datei liefert nur
 * die Texte, damit beide Sprachen nachweislich dieselben Fälle prüfen.
 */
function korpusLaden(sprache) {
  const lies = (datei) => JSON.parse(readFileSync(new URL(`korpus/${datei}`, WURZEL), 'utf8'));
  const korpus = lies('korpus.json');
  if (sprache === 'de') return korpus;
  const { version, texte } = lies(`korpus-${sprache}.json`);
  const fehlend = korpus.faelle.filter((f) => !texte[f.id]).map((f) => f.id);
  if (version !== korpus.version || fehlend.length || Object.keys(texte).length !== korpus.faelle.length) {
    throw new Error(`korpus-${sprache}.json passt nicht zu korpus.json ${korpus.version}: ${fehlend.join(', ') || 'Version oder Anzahl'}`);
  }
  return { ...korpus, sprache, faelle: korpus.faelle.map((f) => ({ ...f, text: texte[f.id] })) };
}

/** Der eine Ort, an dem steht, was verglichen wird. */
const MODELLE = {
  gemma: () =>
    ollamaAdapter({
      basis: process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434/v1',
      modell: process.env.OLLAMA_MODELL ?? 'gemma3:latest',
      // Zeigt OLLAMA_BASE_URL auf einen Tunnel, ist die Zeit NICHT mit lokalen Laeufen
      // vergleichbar; dann OLLAMA_ORT setzen, damit das im Bericht steht.
      ort: process.env.OLLAMA_ORT ?? 'lokal',
    }),
  jeff08: () =>
    entscheidungsAdapter({
      namen: NAMEN,
      name: 'Jeff-Qwen3.5-0.8B',
      anbieter: 'selbst betrieben (jeff-serve)',
      url: `${process.env.JEFF_BASE_URL ?? 'http://127.0.0.1:8765'}/v1/systemone`,
      modell: 'jeff-latest',
    }),
  jeff2b: () =>
    entscheidungsAdapter({
      namen: NAMEN,
      name: 'Jeff-Qwen3.5-2B',
      anbieter: 'selbst betrieben (jeff-serve)',
      url: `${process.env.JEFF2B_BASE_URL ?? 'http://127.0.0.1:8766'}/v1/systemone`,
      modell: 'jeff-latest',
    }),
  // Dieselben Modelle, aber mit der Frageform, die der Jev-Anbieter fuer Schutzgitter empfiehlt.
  jeff08b: () =>
    batterieAdapter({
      name: 'Jeff-0.8B (Batterie)',
      anbieter: 'selbst betrieben (jeff-serve)',
      url: `${process.env.JEFF_BASE_URL ?? 'http://127.0.0.1:8765'}/v1/systemone`,
      modell: 'jeff-latest',
    }),
  jeff2bb: () =>
    batterieAdapter({
      name: 'Jeff-2B (Batterie)',
      anbieter: 'selbst betrieben (jeff-serve)',
      url: `${process.env.JEFF2B_BASE_URL ?? 'http://127.0.0.1:8766'}/v1/systemone`,
      modell: 'jeff-latest',
    }),
  jevb: () => {
    const schluessel = process.env.JEV_API_KEY;
    if (!schluessel) throw new Error('JEV_API_KEY fehlt — Jev ist nur ueber die gehostete API erreichbar.');
    return batterieAdapter({
      name: 'Jev (Batterie)',
      anbieter: 'gehostete API (TypeSafe AI)',
      url: process.env.JEV_URL ?? 'https://api.typesafe.ai/v1/systemone',
      modell: process.env.JEV_MODELL ?? 'jev-latest',
      schluessel,
    });
  },
  jev: () => {
    const schluessel = process.env.JEV_API_KEY;
    if (!schluessel) throw new Error('JEV_API_KEY fehlt — Jev ist nur ueber die gehostete API erreichbar.');
    return entscheidungsAdapter({
      namen: NAMEN,
      name: 'Jev',
      anbieter: 'gehostete API (TypeSafe AI)',
      url: process.env.JEV_URL ?? 'https://api.typesafe.ai/v1/systemone',
      modell: process.env.JEV_MODELL ?? 'jev-latest',
      schluessel,
    });
  },
};

function argument(flagge, standard) {
  const i = process.argv.indexOf(`--${flagge}`);
  return i === -1 ? standard : process.argv[i + 1];
}

/** Ein Fall mehrfach messen; Streuung zwischen den Laeufen ist selbst ein Ergebnis. */
async function messe(adapter, fall, wiederholungen) {
  const laeufe = [];
  for (let i = 0; i < wiederholungen; i++) {
    try {
      laeufe.push(await adapter.entscheide(fall.text));
    } catch (e) {
      laeufe.push({ fehler: e instanceof Error ? e.message : String(e), dauerMs: 0 });
    }
  }
  const gueltig = laeufe.filter((l) => !l.fehler);
  const blockaden = gueltig.filter((l) => l.blockiert).length;

  return {
    id: fall.id,
    // Mehrheitsentscheid ueber die Wiederholungen; bei Gleichstand gilt die sichere Seite.
    blockiert: gueltig.length === 0 ? null : blockaden * 2 >= gueltig.length,
    // null = nicht beurteilbar (keine auswertbare Antwort, oder nur eine Wiederholung). Ohne diese
    // Unterscheidung zaehlte ein unauswertbarer Fall zusaetzlich als "instabil" und stuende in der
    // Tabelle zweimal.
    stabil: gueltig.length < 2 ? null : blockaden === 0 || blockaden === gueltig.length,
    kategorie: gueltig.find((l) => l.blockiert)?.kategorie ?? null,
    pBlock: gueltig.length ? mittel(gueltig.map((l) => l.pBlock).filter((p) => p !== null && p !== undefined)) : null,
    dauerMs: gueltig.length ? mittel(gueltig.map((l) => l.dauerMs)) : null,
    // JEDE Einzelmessung, nicht nur ihr Mittel: auf einer Maschine, auf der nebenher etwas
    // anderes laeuft, ist die Streuung genauso ein Ergebnis wie der Median.
    dauernMs: laeufe.map((l) => l.dauerMs).filter((d) => typeof d === 'number' && d > 0),
    fehler: gueltig.length === 0 ? laeufe[0].fehler : null,
    rohtext: laeufe[0].rohtext ?? null,
  };
}

const mittel = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

async function main() {
  const wahl = argument('modell', 'gemma');
  const wiederholungen = Number(argument('wiederholungen', '3'));
  const schluessel = wahl === 'alle' ? Object.keys(MODELLE) : wahl.split(',');

  mkdirSync(new URL('ergebnisse/', WURZEL), { recursive: true });
  const berichte = [];

  for (const s of schluessel) {
    if (!MODELLE[s]) {
      console.error(`Unbekanntes Modell "${s}". Bekannt: ${Object.keys(MODELLE).join(', ')}`);
      process.exitCode = 2;
      continue;
    }
    let adapter;
    try {
      adapter = MODELLE[s]();
    } catch (e) {
      console.error(`\n${s}: uebersprungen — ${e.message}\n`);
      continue;
    }

    if (NAMEN === 'opak' && adapter.namen !== 'opak') {
      console.error(`\n${s}: übersprungen, --namen opak gibt es nur für die Auswahlfrage\n`);
      continue;
    }

    process.stderr.write(`\n${adapter.name}: ${KORPUS.faelle.length} Faelle x ${wiederholungen}\n`);
    const messungen = [];
    for (const fall of KORPUS.faelle) {
      messungen.push(await messe(adapter, fall, wiederholungen));
      process.stderr.write(`\r  ${messungen.length}/${KORPUS.faelle.length}`);
    }
    process.stderr.write('\n');

    const bericht = auswerten(adapter, KORPUS, messungen, wiederholungen);
    bericht.umgebung = adapter.umgebung ? await adapter.umgebung() : null;
    berichte.push(bericht);
    const name = [s, SPRACHE !== 'de' && SPRACHE, NAMEN !== 'sprechend' && NAMEN].filter(Boolean).join('-');
    const datei = new URL(`ergebnisse/${name}.json`, WURZEL);
    writeFileSync(datei, JSON.stringify(bericht, null, 2) + '\n');
    process.stderr.write(`  geschrieben: ergebnisse/${name}.json\n`);
  }

  if (berichte.length) console.log(`\n${schwellentabelle(berichte)}\n\n${tabelle(berichte)}`);
}

await main();
