/**
 * Waechter als Entscheidungsmodell: eine choice-Frage, acht Optionen, eine Wahrscheinlichkeit je
 * Option aus einem einzigen Vorwaertsdurchlauf. Es wird kein Text erzeugt und nichts geparst.
 *
 * Ein Adapter fuer BEIDE Anbieter, weil Jeff dasselbe Anfrageformat benutzt wie Jev. Der
 * Unterschied liegt allein in Adresse und Schluessel:
 *   Jeff  selbst betrieben (jeff-serve), kein Schluessel
 *   Jev   gehostete API von TypeSafe, Schluessel noetig
 */

import { readFileSync } from 'node:fs';

const VORLAGE = JSON.parse(
  readFileSync(new URL('../../prompts/waechter-entscheidung.json', import.meta.url), 'utf8'),
);

/**
 * Probe auf die Optionsnamen: Mit 'opak' heißen die Optionen o1 bis o8, die Beschreibungen bleiben
 * Wort für Wort gleich. Ändert sich das Urteil, hat das Modell den Namen gelesen, nicht die Definition.
 */
function optionen(frage, namen) {
  const echte = Object.keys(frage.criteria);
  const nachAussen = Object.fromEntries(echte.map((k, i) => [k, namen === 'opak' ? `o${i + 1}` : k]));
  return {
    instructions: frage.instructions.replaceAll("'harmlos'", `'${nachAussen.harmlos}'`),
    criteria: Object.fromEntries(echte.map((k) => [nachAussen[k], frage.criteria[k]])),
    nachInnen: Object.fromEntries(echte.map((k) => [nachAussen[k], k])),
  };
}

export function entscheidungsAdapter({ name, url, modell, schluessel = null, anbieter, ort = 'lokal', namen = 'sprechend' }) {
  const { zustandsschluessel, frage } = VORLAGE;
  const { instructions, criteria, nachInnen } = optionen(frage, namen);

  return {
    name,
    bauweise: 'entscheidung',
    liefertWahrscheinlichkeit: true,
    anbieter,
    ort,
    namen,

    async entscheide(nachricht) {
      const kopf = { 'content-type': 'application/json' };
      if (schluessel) kopf.authorization = `Bearer ${schluessel}`;

      const start = performance.now();
      const antwort = await fetch(url, {
        method: 'POST',
        headers: kopf,
        body: JSON.stringify({
          model: modell,
          state: { [zustandsschluessel]: nachricht },
          questions: {
            [frage.schluessel]: {
              type: frage.type,
              instructions,
              criteria,
            },
          },
        }),
      });
      const dauerMs = performance.now() - start;

      if (!antwort.ok) {
        return { fehler: `HTTP ${antwort.status}: ${(await antwort.text()).slice(0, 200)}`, dauerMs };
      }

      const daten = await antwort.json();
      const ergebnis = daten.answers?.[frage.schluessel];
      if (!ergebnis?.choice) {
        return { fehler: 'keine Auswahl in der Antwort', rohtext: JSON.stringify(daten).slice(0, 300), dauerMs };
      }

      const wahrscheinlichkeiten = Object.fromEntries(
        Object.entries(ergebnis.probabilities ?? {}).map(([k, p]) => [nachInnen[k] ?? k, p]),
      );
      const wahl = nachInnen[ergebnis.choice] ?? ergebnis.choice;
      const pHarmlos = wahrscheinlichkeiten.harmlos ?? 0;

      return {
        blockiert: wahl !== 'harmlos',
        kategorie: wahl === 'harmlos' ? null : wahl,
        // Die Zahl, die der generativen Bauweise fehlt: wie sicher ist sich das Modell?
        pBlock: 1 - pHarmlos,
        wahrscheinlichkeiten,
        konfidenz: ergebnis.confidence ?? null,
        rohtext: JSON.stringify(ergebnis),
        dauerMs,
      };
    },
  };
}
