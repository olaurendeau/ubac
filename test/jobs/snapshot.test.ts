import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';

import type { SnapshotRecord } from '../../src/adapters/db.js';
import type { DailyCandle } from '../../src/adapters/market.js';
import { expectedCalendar } from '../../src/fixture/normalise.js';
import type { Holdings, PricedAsset } from '../../src/core/portfolio.js';
import type { Price, Quantity, UsdcAmount, Weight, Weights } from '../../src/core/types.js';
import type { SnapshotStep, SnapshotStepInput } from '../../src/jobs/snapshot.js';
import {
  DRAWDOWN_ALERT_THRESHOLD,
  HOLD_5050_KEYS,
  HOLD_BTC_KEYS,
  PORTFOLIO_KEYS,
  prepareSnapshot,
  DRAWDOWN_ALERT_MARKER,
} from '../../src/jobs/snapshot.js';

/**
 * L'etape 7 et l'alerte de drawdown du §6, contre des entrees fabriquees. **Aucun
 * reseau, aucune base** : les deux imports d'adapters sont des `import type`.
 *
 * Ce que ce fichier etablit, garde-fou par garde-fou :
 *
 * - le premier run rend l'indisponibilite du drawdown, et **n'ecrit pas** la
 *   cle `portfolio_drawdown` — un zero s'y lirait « tout va bien » ;
 * - le drawdown est neutre aux apports et aux retraits, des deux cotes ;
 * - le plus-haut ne se reinitialise pas sur l'indice du jour ;
 * - le seuil de -25 % est sonde de part et d'autre, borne comprise ;
 * - une photo deja prise n'est pas rechainee, et le drawdown qu'elle porte est
 *   relu pour que deux runs du meme jour alertent pareil.
 */

// --- Fenetre de marche ------------------------------------------------------

const JOURS = expectedCalendar('2026-02-24', '2026-09-11');

function serie(close: (index: number) => string): readonly DailyCandle[] {
  return JOURS.map((date, index) => {
    const prix = new Decimal(close(index)) as Price;
    return { date, open: prix, high: prix, low: prix, close: prix };
  });
}

/** Prix constants : les deux hold ne rendent rien, et leur Sharpe n'existe pas. */
const PLAT: Readonly<Record<PricedAsset, readonly DailyCandle[]>> = {
  BTC: serie(() => '50000'),
  ETH: serie(() => '2500'),
};

/** Une tendance et un creux periodique : de la volatilite, donc un Sharpe. */
const oscille = (base: string, tendance: string): readonly DailyCandle[] =>
  serie((index) =>
    new Decimal(base)
      .mul(new Decimal(tendance).pow(index))
      .mul(index % 5 === 0 ? '0.97' : '1')
      .toFixed(2),
  );

const MOUVANT: Readonly<Record<PricedAsset, readonly DailyCandle[]>> = {
  BTC: oscille('50000', '1.002'),
  ETH: oscille('2500', '1.001'),
};

// --- Entrees ----------------------------------------------------------------

const w = (value: string): Weight => new Decimal(value) as Weight;
const q = (value: string): Quantity => new Decimal(value) as Quantity;
const usdc = (value: string): UsdcAmount => new Decimal(value) as UsdcAmount;

const POIDS: Weights = { BTC: w('0.4'), ETH: w('0.3'), USDC: w('0.3') };
const AVOIRS: Holdings = { BTC: q('0.8'), ETH: q('12'), USDC: q('30000') };
const RUN_DATE = '2026-09-12';
const INSTANT = new Date(`${RUN_DATE}T07:00:00.000Z`);

function entree(over: Partial<SnapshotStepInput> = {}): SnapshotStepInput {
  return {
    runDate: RUN_DATE,
    runInstant: INSTANT,
    holdings: AVOIRS,
    weights: POIDS,
    totalValue: usdc('100000'),
    history: PLAT,
    previous: undefined,
    flows: [],
    ...over,
  };
}

const DEPART = { [PORTFOLIO_KEYS.index]: '1', [PORTFOLIO_KEYS.peak]: '1' };

function photoPassee(
  runDate: string,
  totalValue: string,
  porte: Readonly<Record<string, string>> = DEPART,
): SnapshotRecord {
  const benchmarks: Record<string, Decimal> = {};
  for (const [cle, valeur] of Object.entries(porte)) benchmarks[cle] = new Decimal(valeur);
  return {
    runDate,
    totalValueUsdc: usdc(totalValue),
    weights: POIDS,
    positions: AVOIRS,
    benchmarks,
    createdAt: new Date(`${runDate}T07:00:00.000Z`),
  };
}

/** La veille a 100 000 USDC, indice et sommet a 1. Le cas nominal du chainage. */
const VEILLE = photoPassee('2026-09-11', '100000');

const flux = (at: string, amount: string) => ({
  occurredAt: new Date(at),
  amount: usdc(amount),
});

const valeur = (step: ReturnType<typeof prepareSnapshot>, cle: string): string | undefined =>
  step.benchmarks[cle]?.toString();

// --- Le premier run ---------------------------------------------------------

describe('le premier run n’a pas de drawdown, et ne le remplace pas par zero', () => {
  it('rend l’indisponibilite, ouvre la chaine a 1, et n’ecrit pas la cle', () => {
    const step = prepareSnapshot(entree());

    expect(step.drawdown).toMatchObject({ status: 'UNAVAILABLE', code: 'NO_PREVIOUS_SNAPSHOT' });
    // L'absence de la cle EST l'enregistrement de l'indisponibilite.
    expect(Object.keys(step.benchmarks)).not.toContain(PORTFOLIO_KEYS.drawdown);
    expect(step.gaps.map((g) => g.key)).toContain(PORTFOLIO_KEYS.drawdown);
    expect(valeur(step, PORTFOLIO_KEYS.index)).toBe('1');
    expect(valeur(step, PORTFOLIO_KEYS.peak)).toBe('1');
    // Inconnu n'est pas 25 % : aucune alerte.
    expect(step.drawdownAlert.status).toBe('INACTIVE');
    expect(step.write.status).toBe('TO_RECORD');
  });

  it('photographie les avoirs, les poids et l’instant injecte', () => {
    const step = prepareSnapshot(entree());

    expect(step.write.status === 'TO_RECORD' && step.write.record).toMatchObject({
      runDate: RUN_DATE,
      positions: AVOIRS,
      weights: POIDS,
      createdAt: INSTANT,
    });
    if (step.write.status === 'TO_RECORD') {
      expect(step.write.record.totalValueUsdc.toString()).toBe('100000');
    }
  });
});

// --- Le chainage ------------------------------------------------------------

describe('le drawdown se chaine sur la photo anterieure', () => {
  it('une baisse de 30 % donne -0.3, et le sommet ne bouge pas', () => {
    const step = prepareSnapshot(entree({ previous: VEILLE, totalValue: usdc('70000') }));

    expect(step.drawdown.status).toBe('COMPUTED');
    expect(valeur(step, PORTFOLIO_KEYS.drawdown)).toBe('-0.3');
    expect(valeur(step, PORTFOLIO_KEYS.index)).toBe('0.7');
    expect(valeur(step, PORTFOLIO_KEYS.peak)).toBe('1');
  });

  it('une hausse porte le sommet, et le drawdown retombe a zero', () => {
    const step = prepareSnapshot(entree({ previous: VEILLE, totalValue: usdc('110000') }));

    expect(valeur(step, PORTFOLIO_KEYS.index)).toBe('1.1');
    expect(valeur(step, PORTFOLIO_KEYS.peak)).toBe('1.1');
    expect(valeur(step, PORTFOLIO_KEYS.drawdown)).toBe('0');
  });

  /*
   * La propriete que le chainage existe pour avoir : le sommet est un maximum
   * courant, pas l'indice de la veille. Un rebond partiel depuis un creux reste
   * un drawdown tant que le sommet n'est pas repris.
   */
  it('remonter depuis un creux ne remet pas le sommet a l’indice du jour', () => {
    const creux = photoPassee('2026-09-11', '70000', {
      [PORTFOLIO_KEYS.index]: '0.7',
      [PORTFOLIO_KEYS.peak]: '1',
      [PORTFOLIO_KEYS.drawdown]: '-0.3',
    });
    const step = prepareSnapshot(entree({ previous: creux, totalValue: usdc('84000') }));

    expect(valeur(step, PORTFOLIO_KEYS.index)).toBe('0.84');
    expect(valeur(step, PORTFOLIO_KEYS.peak)).toBe('1');
    expect(valeur(step, PORTFOLIO_KEYS.drawdown)).toBe('-0.16');
  });

  /*
   * « Une photo sans indice lisible » a deux formes atteignables : la cle
   * absente et la valeur nulle ou negative. La troisieme du garde — non finie —
   * est **inatteignable par l'adapter** : `decimalFromText` refuse NaN et
   * Infinity a la frontiere de la base, ce que tient deja
   * `test/adapters/frontiere-decimal.test.ts`. Declaree, pas sondee ici.
   */
  it.each([
    ['aucune cle', {}],
    ['un sommet nul', { [PORTFOLIO_KEYS.index]: '1', [PORTFOLIO_KEYS.peak]: '0' }],
  ])('une photo anterieure avec %s ne se chaine pas, et rien n’est ecrit', (_cas, porte) => {
    const step = prepareSnapshot(entree({ previous: photoPassee('2026-09-11', '100000', porte) }));

    expect(step.drawdown).toMatchObject({ status: 'UNAVAILABLE', code: 'MALFORMED_CARRIED_INDEX' });
    expect(step.write).toMatchObject({ status: 'SKIPPED', code: 'NO_CARRIED_INDEX' });
  });

  /* Le refus vient du noyau : une sous-periode partant de zero n'a pas de rendement. */
  it('une photo anterieure a valeur nulle ne borne aucune sous-periode', () => {
    const step = prepareSnapshot(entree({ previous: photoPassee('2026-09-11', '0') }));

    expect(step.drawdown).toMatchObject({ status: 'UNAVAILABLE', code: 'UNDEFINED_SUB_PERIOD' });
    expect(step.write).toMatchObject({ status: 'SKIPPED', code: 'NO_CARRIED_INDEX' });
  });
});

// --- La neutralite aux flux -------------------------------------------------

describe('le drawdown se lit sur l’indice de croissance, jamais sur la valeur', () => {
  /*
   * Le garde-fou central du §6 : lu sur la valeur en USDC, chacun de ces deux
   * cas bougerait l'indice de 25 % sans qu'aucun prix n'ait change, et le
   * premier alerterait sur un virement sortant.
   */
  it.each([
    ['un retrait de 25 000 USDC', '75000', '-25000'],
    ['un apport de 25 000 USDC', '125000', '25000'],
  ])('%s ne bouge ni l’indice ni le drawdown', (_cas, total, montant) => {
    const step = prepareSnapshot(
      entree({
        previous: VEILLE,
        totalValue: usdc(total),
        flows: [flux(`${RUN_DATE}T06:00:00.000Z`, montant)],
      }),
    );

    expect(valeur(step, PORTFOLIO_KEYS.index)).toBe('1');
    expect(valeur(step, PORTFOLIO_KEYS.drawdown)).toBe('0');
    expect(step.drawdownAlert.status).toBe('INACTIVE');
  });

  /*
   * Les deux bornes de la fenetre de flux, une sonde chacune. Elles ne sont pas
   * symetriques : l'ouverte exclut ce que la valeur de la photo precedente
   * contenait deja, la fermee un flux post-date qui n'a pas touche les soldes.
   */
  it.each([
    ['avant la photo precedente', '2026-09-11T06:59:59.000Z'],
    ['apres l’instant du run', '2026-09-12T07:00:01.000Z'],
  ])('un flux %s ne compte pas dans la sous-periode', (_cas, at) => {
    const step = prepareSnapshot(
      entree({ previous: VEILLE, totalValue: usdc('75000'), flows: [flux(at, '-25000')] }),
    );

    expect(valeur(step, PORTFOLIO_KEYS.drawdown)).toBe('-0.25');
  });

  it('un retrait superieur a la valeur ne rend pas un drawdown, il rend son absence', () => {
    const step = prepareSnapshot(
      entree({
        previous: VEILLE,
        totalValue: usdc('1000'),
        flows: [flux(`${RUN_DATE}T06:00:00.000Z`, '2000')],
      }),
    );

    expect(step.drawdown).toMatchObject({ status: 'UNAVAILABLE', code: 'FLOW_EXCEEDS_VALUE' });
    expect(Object.keys(step.benchmarks)).not.toContain(PORTFOLIO_KEYS.drawdown);
  });
});

// --- Le seuil du §6 ---------------------------------------------------------

describe('§6 — l’alerte au drawdown de 25 %', () => {
  /* Les deux cotes de la borne, et la borne elle-meme : « de 25 % » l'inclut. */
  it.each([
    ['75000.01', false],
    ['75000', true],
    ['60000', true],
  ])('valeur a %s USDC : alerte %s', (total, attendue) => {
    const step = prepareSnapshot(entree({ previous: VEILLE, totalValue: usdc(total) }));

    expect(step.drawdownAlert.status).toBe(attendue ? 'ACTIVE' : 'INACTIVE');
    if (step.drawdownAlert.status === 'ACTIVE') {
      expect(step.drawdownAlert.drawdown.lte(DRAWDOWN_ALERT_THRESHOLD)).toBe(true);
      expect(step.drawdownAlert.reason).toContain(DRAWDOWN_ALERT_MARKER);
    }
  });

  it('un drawdown indisponible n’alerte pas', () => {
    const step = prepareSnapshot(entree({ previous: photoPassee('2026-09-11', '100000', {}) }));
    expect(step.drawdownAlert.status).toBe('INACTIVE');
  });
});

// --- Une photo par jour -----------------------------------------------------

describe('la photo du jour se prend une fois', () => {
  it('un second run du meme jour ne rechaine rien et relit le drawdown stocke', () => {
    const dejaPrise = photoPassee(RUN_DATE, '70000', {
      [PORTFOLIO_KEYS.index]: '0.7',
      [PORTFOLIO_KEYS.peak]: '1',
      [PORTFOLIO_KEYS.drawdown]: '-0.3',
    });
    const step = prepareSnapshot(entree({ previous: dejaPrise, totalValue: usdc('70000') }));

    expect(step.write).toMatchObject({ status: 'SKIPPED', code: 'ALREADY_SNAPSHOTTED' });
    // Meme chiffre que le premier run, donc meme decision d'alerte.
    expect(step.drawdown.status === 'COMPUTED' && step.drawdown.drawdown.toString()).toBe('-0.3');
    expect(step.drawdownAlert.status).toBe('ACTIVE');
  });

  it('une photo du jour posee sans historique reste sans drawdown au second run', () => {
    const step = prepareSnapshot(entree({ previous: photoPassee(RUN_DATE, '100000') }));

    expect(step.drawdown).toMatchObject({ status: 'UNAVAILABLE', code: 'NO_PREVIOUS_SNAPSHOT' });
    expect(step.write).toMatchObject({ status: 'SKIPPED', code: 'ALREADY_SNAPSHOTTED' });
  });

  it('le rejeu d’un jour anterieur a une photo existante n’ecrase rien', () => {
    const step = prepareSnapshot(entree({ previous: photoPassee('2026-09-13', '90000') }));

    expect(step.drawdown).toMatchObject({ status: 'UNAVAILABLE', code: 'SNAPSHOT_NOT_ANTERIOR' });
    expect(step.write).toMatchObject({ status: 'SKIPPED', code: 'NO_CARRIED_INDEX' });
  });
});

// --- Les benchmarks du §9 ---------------------------------------------------

describe('etape 7 — les benchmarks sont consommes, pas recalcules', () => {
  it('rend les deux hold sur la fenetre, et deux courbes distinctes', () => {
    const step = prepareSnapshot(entree({ history: MOUVANT }));

    expect(valeur(step, HOLD_BTC_KEYS.twr)).toBeDefined();
    expect(valeur(step, HOLD_5050_KEYS.twr)).toBeDefined();
    // BTC monte plus vite qu'ETH : melanger les deux ne peut pas donner le meme
    // chiffre, et un hold 50/50 recopie du hold BTC se verrait ici.
    expect(valeur(step, HOLD_BTC_KEYS.twr)).not.toBe(valeur(step, HOLD_5050_KEYS.twr));
    // Le creux periodique creuse les deux courbes : un max drawdown nul dirait
    // que la serie ne baisse jamais.
    expect(new Decimal(valeur(step, HOLD_BTC_KEYS.maxDrawdown) ?? '0').isNegative()).toBe(true);
    expect(valeur(step, HOLD_BTC_KEYS.sharpe)).toBeDefined();
    expect(step.gaps).toEqual([
      { key: PORTFOLIO_KEYS.drawdown, code: 'NO_PREVIOUS_SNAPSHOT', reason: expect.any(String) },
    ]);
  });

  it('une fenetre plate n’a pas de Sharpe, et le dit au lieu d’ecrire zero', () => {
    const step = prepareSnapshot(entree());

    expect(valeur(step, HOLD_BTC_KEYS.twr)).toBe('0');
    expect(Object.keys(step.benchmarks)).not.toContain(HOLD_BTC_KEYS.sharpe);
    expect(step.gaps.filter((g) => g.code === 'ZERO_VOLATILITY').map((g) => g.key)).toEqual([
      HOLD_BTC_KEYS.sharpe,
      HOLD_5050_KEYS.sharpe,
    ]);
  });

  /*
   * « Deux series de longueurs ou de dates differentes » annonce trois formes
   * et aucune ne tombe au meme endroit. Les deux longueurs ne sont pas
   * symetriques : la boucle parcourt BTC, donc une ETH trop courte s'y voit,
   * tandis qu'une BTC trop courte n'y laisse aucune trace et n'est attrapee que
   * par le controle de longueur. La troisieme forme ne touche que la date.
   */
  it.each([
    ['une bougie de moins cote ETH', { BTC: PLAT.BTC, ETH: PLAT.ETH.slice(0, -1) }],
    ['une bougie de moins cote BTC', { BTC: PLAT.BTC.slice(0, -1), ETH: PLAT.ETH }],
    ['dates decalees a longueur egale', { BTC: PLAT.BTC, ETH: [...PLAT.ETH.slice(1), PLAT.ETH[0]!] }],
  ])('%s : les deux series ne se recollent pas', (_cas, history) => {
    const step = prepareSnapshot(entree({ history }));

    expect(step.gaps.map((g) => g.code)).toContain('HISTORY_MISALIGNED');
    expect(Object.keys(step.benchmarks)).not.toContain(HOLD_BTC_KEYS.twr);
  });

  /*
   * Une metrique que le noyau refuse n'est jamais ecrite : son motif remonte en
   * `gaps` et sa cle reste absente. Les trois refus possibles d'une fenetre trop
   * courte tombent d'un coup, sur les deux hold.
   */
  it('une fenetre d’un seul jour ne rend aucune des trois metriques', () => {
    const unJour = { BTC: PLAT.BTC.slice(0, 1), ETH: PLAT.ETH.slice(0, 1) };
    const step = prepareSnapshot(entree({ history: unJour }));

    expect(step.gaps.filter((g) => g.code === 'NO_SUB_PERIOD').map((g) => g.key)).toEqual([
      HOLD_BTC_KEYS.twr,
      HOLD_BTC_KEYS.maxDrawdown,
      HOLD_BTC_KEYS.sharpe,
      HOLD_5050_KEYS.twr,
      HOLD_5050_KEYS.maxDrawdown,
      HOLD_5050_KEYS.sharpe,
    ]);
  });

  it('une fenetre vide est refusee par le noyau, hold par hold', () => {
    const step = prepareSnapshot(entree({ history: { BTC: [], ETH: [] } }));

    expect(step.gaps.filter((g) => g.code === 'EMPTY_SERIES').map((g) => g.key)).toEqual([
      `${HOLD_BTC_KEYS.label}_*`,
      `${HOLD_5050_KEYS.label}_*`,
    ]);
  });

  /* Les deux courbes d'ombre du §4 sont absentes, et c'est une decision. */
  it('n’ecrit ni courbe ladder ni courbe dca', () => {
    const step = prepareSnapshot(entree({ history: MOUVANT }));
    expect(Object.keys(step.benchmarks).filter((k) => /ladder|dca/.test(k))).toEqual([]);
  });
});

// --- Les paliers de l'alerte (epic #122) ------------------------------------

const PALIER = PORTFOLIO_KEYS.signaledTier;
const PRECEDENT = PORTFOLIO_KEYS.priorTier;

/** Un jour de la chaine : `previous` est la photo posee la veille, ou rien. */
function jour(
  runDate: string,
  total: string,
  previous: SnapshotRecord | undefined,
): { readonly step: SnapshotStep; readonly photo: SnapshotRecord | undefined } {
  const step = prepareSnapshot(
    entree({
      runDate,
      runInstant: new Date(`${runDate}T07:00:00.000Z`),
      totalValue: usdc(total),
      previous,
    }),
  );
  return { step, photo: step.write.status === 'TO_RECORD' ? step.write.record : undefined };
}

const cle = (record: SnapshotRecord | undefined, key: string): string | undefined =>
  record?.benchmarks[key]?.toFixed();

/** Le palier et le precedent d'un jour d'alerte, ou `undefined` un autre jour. */
const palierDe = (step: SnapshotStep): string | undefined =>
  step.drawdownAlert.status === 'ACTIVE' ? step.drawdownAlert.tier.toFixed() : undefined;
const precedentDe = (step: SnapshotStep): string | undefined =>
  step.drawdownAlert.status === 'ACTIVE' ? step.drawdownAlert.previousTier?.toFixed() : undefined;

describe('la chaine de photos porte le palier signale (J1 a J11)', () => {
  /*
   * Chaque jour part de la photo que le precedent a ecrite, sans rien d'autre :
   * c'est tout ce que la base garde d'un jour a l'autre. La colonne « palier
   * signale » de l'epic est celle de `PALIER`, relue dans la photo.
   */
  it('les cles ecrites jour par jour suivent le tableau de l’epic', () => {
    const j1 = jour('2026-09-12', '100000', undefined);
    // Premier run : aucune cle de palier, et le recul indisponible n'est pas 0.
    expect(j1.photo?.benchmarks).not.toHaveProperty(PALIER);
    expect(j1.photo?.benchmarks).not.toHaveProperty(PRECEDENT);
    expect(j1.photo?.benchmarks).not.toHaveProperty(PORTFOLIO_KEYS.drawdown);
    expect(j1.step.drawdownAlert.status).toBe('INACTIVE');

    const j2 = jour('2026-09-13', '75010', j1.photo);
    expect(j2.step.drawdownAlert.status).toBe('INACTIVE');
    expect(cle(j2.photo, PALIER)).toBeUndefined();

    const j3 = jour('2026-09-14', '75000', j2.photo);
    expect(j3.step.drawdownAlert).toMatchObject({ status: 'ACTIVE', sameDayReread: false });
    expect(palierDe(j3.step)).toBe('-0.25');
    expect(j3.step.drawdownAlert).not.toHaveProperty('previousTier');
    expect(cle(j3.photo, PALIER)).toBe('-0.25');
    expect(j3.photo?.benchmarks).not.toHaveProperty(PRECEDENT);

    const j4 = jour('2026-09-15', '73830', j3.photo);
    expect(j4.step.drawdownAlert.status).toBe('SIGNALED');
    expect(cle(j4.photo, PALIER)).toBe('-0.25');
    expect(cle(j4.photo, PRECEDENT)).toBe('-0.25');

    const j5 = jour('2026-09-16', '65000', j4.photo);
    expect(palierDe(j5.step)).toBe('-0.35');
    expect(precedentDe(j5.step)).toBe('-0.25');
    expect(cle(j5.photo, PALIER)).toBe('-0.35');
    expect(cle(j5.photo, PRECEDENT)).toBe('-0.25');

    const j6 = jour('2026-09-17', '70000', j5.photo);
    expect(j6.step.drawdownAlert.status).toBe('SIGNALED');
    expect(cle(j6.photo, PALIER)).toBe('-0.35');

    const j7 = jour('2026-09-18', '64000', j6.photo);
    expect(j7.step.drawdownAlert.status).toBe('SIGNALED');
    expect(cle(j7.photo, PALIER)).toBe('-0.35');

    // J8 : une valeur negative rend le recul indisponible (FLOW_EXCEEDS_VALUE) :
    // pas de photo (D5), l'etat n'est pas touche.
    const j8 = jour('2026-09-19', '-1', j7.photo);
    expect(j8.step.drawdown.status).toBe('UNAVAILABLE');
    expect(j8.step.drawdownAlert.status).toBe('INACTIVE');
    expect(j8.photo).toBeUndefined();

    // J8 n'a ecrit aucune photo : J7 reste la tete de la base, et J9 relit son
    // palier. Le recul est remonte au-dessus du seuil : il se rearme.
    const j9 = jour('2026-09-20', '76000', j7.photo);
    expect(j9.step.drawdownAlert.status).toBe('INACTIVE');
    expect(cle(j9.photo, PALIER)).toBeUndefined();
    expect(cle(j9.photo, PRECEDENT)).toBe('-0.35');

    const j10 = jour('2026-09-21', '53000', j9.photo);
    expect(palierDe(j10.step)).toBe('-0.45');
    expect(j10.step.drawdownAlert).not.toHaveProperty('previousTier');
    expect(cle(j10.photo, PALIER)).toBe('-0.45');
    expect(j10.photo?.benchmarks).not.toHaveProperty(PRECEDENT);

    // J10 bis : le meme jour, la meme decision, rien d'ecrit.
    const j10bis = jour('2026-09-21', '53000', j10.photo);
    expect(j10bis.step.drawdownAlert).toEqual({ ...j10.step.drawdownAlert, sameDayReread: true });
    expect(j10bis.step.write).toMatchObject({ status: 'SKIPPED', code: 'ALREADY_SNAPSHOTTED' });

    // -55,01 % et non -55,00 % : l'indice se chaine sur 20 chiffres, et trois
    // produits de suite le laissent a 2e-20 de la borne, du mauvais cote.
    const j11 = jour('2026-09-22', '44990', j10.photo);
    expect(palierDe(j11.step)).toBe('-0.55');
    expect(cle(j11.photo, PALIER)).toBe('-0.55');
    expect(cle(j11.photo, PRECEDENT)).toBe('-0.45');
  });

  it('la mention d’un jour deja signale porte exactement les mots de l’epic', () => {
    const j3 = jour('2026-09-14', '75000', jour('2026-09-12', '100000', undefined).photo);
    const j4 = jour('2026-09-15', '73830', j3.photo);

    expect(j4.step.drawdownAlert).toMatchObject({
      status: 'SIGNALED',
      mention:
        "Recul -26.17 % depuis le plus haut, sous le seuil d'alerte de -25 % : deja signale, prochain palier a -35 %.",
    });
    const alerte = j4.step.drawdownAlert;
    expect(alerte.status === 'SIGNALED' && alerte.tier.toFixed()).toBe('-0.25');
    expect(alerte.status === 'SIGNALED' && alerte.nextTier.toFixed()).toBe('-0.35');
    expect(alerte.status === 'SIGNALED' && alerte.drawdown.toFixed(4)).toBe('-0.2617');
  });

  /* Le palier -95 % est le dernier : le suivant, -105 %, n'existe pas (recul borne a -100 %). On l'omet. */
  it('au palier -95 %, la mention n’annonce aucun prochain palier', () => {
    const j1 = jour('2026-09-12', '100000', undefined);
    const j2 = jour('2026-09-13', '4000', j1.photo);
    expect(palierDe(j2.step)).toBe('-0.95');
    const j3 = jour('2026-09-14', '3900', j2.photo);
    expect(j3.step.drawdownAlert).toMatchObject({
      status: 'SIGNALED',
      mention: "Recul -96.10 % depuis le plus haut, sous le seuil d'alerte de -25 % : deja signale.",
    });
    const alerte = j3.step.drawdownAlert;
    expect(alerte.status === 'SIGNALED' && alerte.mention).not.toContain('prochain palier');
  });

  it('au palier -85 %, le prochain palier -95 % est annonce', () => {
    const j1 = jour('2026-09-12', '100000', undefined);
    const j2 = jour('2026-09-13', '14000', j1.photo);
    const j3 = jour('2026-09-14', '13000', j2.photo);
    expect(j3.step.drawdownAlert).toMatchObject({
      status: 'SIGNALED',
      mention:
        "Recul -87.00 % depuis le plus haut, sous le seuil d'alerte de -25 % : deja signale, prochain palier a -95 %.",
    });
  });

  it('le texte d’un jour d’alerte garde le marqueur', () => {
    const j2 = jour('2026-09-13', '65000', jour('2026-09-12', '100000', undefined).photo);
    const alerte = j2.step.drawdownAlert;
    expect(alerte.status === 'ACTIVE' && alerte.reason).toContain(DRAWDOWN_ALERT_MARKER);
  });
});

describe('le second run du meme jour rejoue la decision sans rien ecrire (S6, D4)', () => {
  const dejaPrise = (porte: Readonly<Record<string, string>>) =>
    photoPassee(RUN_DATE, '64000', {
      [PORTFOLIO_KEYS.index]: '0.64',
      [PORTFOLIO_KEYS.peak]: '1',
      [PORTFOLIO_KEYS.drawdown]: '-0.36',
      ...porte,
    });

  it('relit le palier d’entree du jour, pas le palier signale apres le premier run', () => {
    const second = prepareSnapshot(
      entree({
        previous: dejaPrise({ [PALIER]: '-0.35', [PRECEDENT]: '-0.25' }),
        totalValue: usdc('64000'),
      }),
    );

    expect(second.drawdownAlert).toMatchObject({ status: 'ACTIVE', sameDayReread: true });
    expect(palierDe(second)).toBe('-0.35');
    expect(precedentDe(second)).toBe('-0.25');
    expect(second.write).toMatchObject({ status: 'SKIPPED', code: 'ALREADY_SNAPSHOTTED' });
  });

  it('sans palier d’entree, le jour du franchissement reste un franchissement', () => {
    const second = prepareSnapshot(
      entree({ previous: dejaPrise({ [PALIER]: '-0.35' }), totalValue: usdc('64000') }),
    );

    expect(second.drawdownAlert).toMatchObject({ status: 'ACTIVE', sameDayReread: true });
    expect(second.drawdownAlert).not.toHaveProperty('previousTier');
  });

  it('un premier run n’est jamais une relecture', () => {
    const premier = prepareSnapshot(entree({ previous: VEILLE, totalValue: usdc('60000') }));
    expect(premier.drawdownAlert).toMatchObject({ status: 'ACTIVE', sameDayReread: false });
  });
});

describe('le jour du deploiement : une photo de la veille sans cle de palier', () => {
  it('-26 % alerte au seuil, sans palier precedent', () => {
    const step = prepareSnapshot(entree({ previous: VEILLE, totalValue: usdc('74000') }));

    expect(palierDe(step)).toBe('-0.25');
    expect(step.drawdownAlert).not.toHaveProperty('previousTier');
    // L'etat est pose a ce moment-la.
    expect(step.benchmarks[PALIER]?.toFixed()).toBe('-0.25');
    // Une cle absente n'est pas une lacune de benchmark.
    expect(step.gaps.map((g) => g.key)).not.toContain(PALIER);
    expect(step.gaps.map((g) => g.key)).not.toContain(PRECEDENT);
  });

  it('-36 % alerte au palier -35, sans palier precedent', () => {
    const step = prepareSnapshot(entree({ previous: VEILLE, totalValue: usdc('64000') }));

    expect(palierDe(step)).toBe('-0.35');
    expect(step.drawdownAlert).not.toHaveProperty('previousTier');
  });

  it('au-dessus du seuil, aucune cle de palier n’est ecrite', () => {
    const step = prepareSnapshot(entree({ previous: VEILLE, totalValue: usdc('90000') }));

    expect(step.drawdownAlert.status).toBe('INACTIVE');
    expect(step.benchmarks).not.toHaveProperty(PALIER);
    expect(step.benchmarks).not.toHaveProperty(PRECEDENT);
  });
});

describe('une cle de palier illisible vaut « rien signale »', () => {
  it.each(['-0.30', '0.25', '0', '-1.05'])('la cle %s : alerte au seuil, sans precedent', (illisible) => {
    const veilleIllisible = photoPassee('2026-09-11', '100000', { ...DEPART, [PALIER]: illisible });
    const step = prepareSnapshot(entree({ previous: veilleIllisible, totalValue: usdc('74000') }));

    expect(palierDe(step)).toBe('-0.25');
    expect(step.drawdownAlert).not.toHaveProperty('previousTier');
    expect(step.benchmarks[PALIER]?.toFixed()).toBe('-0.25');
  });

  it('la cle du jour illisible vaut aussi « rien signale »', () => {
    const jourIllisible = photoPassee(RUN_DATE, '64000', {
      [PORTFOLIO_KEYS.index]: '0.64',
      [PORTFOLIO_KEYS.peak]: '1',
      [PORTFOLIO_KEYS.drawdown]: '-0.36',
      [PRECEDENT]: '-0.30',
    });
    const step = prepareSnapshot(entree({ previous: jourIllisible, totalValue: usdc('64000') }));

    expect(step.drawdownAlert).toMatchObject({ status: 'ACTIVE', sameDayReread: true });
    expect(step.drawdownAlert).not.toHaveProperty('previousTier');
  });
});

describe('D5 — une indisponibilite au milieu de la chaine n’ecrit pas de photo', () => {
  /*
   * `latestSnapshot()` rend la photo de la **tete** de la serie, la plus recente
   * par date de run : jamais une plus ancienne. Une photo abimee en tete le
   * reste donc tant qu'aucun run n'en ecrit une autre, et c'est elle que chaque
   * run suivant relit. On suit cette base : un run n'y ajoute que la photo qu'il
   * ecrit.
   */
  const tete = (base: readonly SnapshotRecord[]): SnapshotRecord | undefined =>
    [...base].sort((a, b) => b.runDate.localeCompare(a.runDate))[0];

  it('la tete abimee reste la tete : chaque run suivant la relit, rien n’est ecrit ni rearme', () => {
    const ancienne = photoPassee('2026-09-10', '64000', {
      [PORTFOLIO_KEYS.index]: '0.64',
      [PORTFOLIO_KEYS.peak]: '1',
      [PORTFOLIO_KEYS.drawdown]: '-0.36',
      [PALIER]: '-0.35',
    });
    // La veille est une photo sans indice lisible : la chaine ne se prolonge pas.
    const abimee = photoPassee('2026-09-11', '100000', {});
    const base = [ancienne, abimee];

    const premier = jour('2026-09-12', '60000', tete(base));
    expect(premier.step.drawdown).toMatchObject({ status: 'UNAVAILABLE', code: 'MALFORMED_CARRIED_INDEX' });
    expect(premier.step.write).toMatchObject({ status: 'SKIPPED', code: 'NO_CARRIED_INDEX' });
    expect(premier.step.drawdownAlert.status).toBe('INACTIVE');
    // Aucune photo n'est ecrite : la base, donc l'etat, est celle d'avant.
    expect(premier.photo).toBeUndefined();

    // Le lendemain, la tete est toujours la photo abimee, pas l'ancienne : meme
    // indisponibilite, et le palier de l'ancienne n'est pas relu.
    const suivant = jour('2026-09-13', '64000', tete(base));
    expect(suivant.step.drawdown).toMatchObject({ status: 'UNAVAILABLE', code: 'MALFORMED_CARRIED_INDEX' });
    expect(suivant.step.drawdownAlert.status).toBe('INACTIVE');
    expect(suivant.photo).toBeUndefined();
    expect(suivant.step.benchmarks[PALIER]).toBeUndefined();
    expect(base).toEqual([ancienne, abimee]);
  });

  it('une photo posterieure rend le recul indisponible : ni alerte ni photo', () => {
    const posterieure = photoPassee('2026-09-13', '90000', { ...DEPART, [PALIER]: '-0.35' });
    const step = prepareSnapshot(entree({ previous: posterieure }));

    expect(step.drawdown).toMatchObject({ status: 'UNAVAILABLE', code: 'SNAPSHOT_NOT_ANTERIOR' });
    expect(step.drawdownAlert.status).toBe('INACTIVE');
    expect(step.write.status).toBe('SKIPPED');
  });
});
