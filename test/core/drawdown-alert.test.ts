import { Decimal } from 'decimal.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  DRAWDOWN_ALERT_STEP,
  DRAWDOWN_ALERT_THRESHOLD,
  decideDrawdownAlert,
  readSignaledTier,
  tierOf,
  type DrawdownAlertDecision,
} from '../../src/core/drawdown-alert.js';

/**
 * Regle pure des paliers de l'alerte drawdown (epic #122, tache #123) : on
 * alerte au franchissement de -25 %, puis a chaque palier plus profond de 10
 * points, sans plafond ; l'alerte se rearme au-dessus de -25 %.
 */

const d = (value: string): Decimal => new Decimal(value);

/** Le palier signale apres le run, en chaine, pour comparer lisiblement. */
function after(decision: DrawdownAlertDecision): string | undefined {
  return decision.signaledAfter?.toFixed();
}

describe('constantes', () => {
  it('le seuil est -0.25 et le pas 0.10, en Decimal', () => {
    expect(DRAWDOWN_ALERT_THRESHOLD).toBeInstanceOf(Decimal);
    expect(DRAWDOWN_ALERT_THRESHOLD.toFixed()).toBe('-0.25');
    expect(DRAWDOWN_ALERT_STEP).toBeInstanceOf(Decimal);
    expect(DRAWDOWN_ALERT_STEP.toFixed()).toBe('0.1');
  });
});

describe('tierOf, comparaison exacte et bornes incluses (D2)', () => {
  it('S1 : -0.25 pile est au palier -0.25', () => {
    expect(tierOf(d('-0.25'))?.toFixed()).toBe('-0.25');
  });

  it('S1 : -0.2499 et -0.24996 sont au-dessus du seuil, donc rien', () => {
    expect(tierOf(d('-0.2499'))).toBeUndefined();
    expect(tierOf(d('-0.24996'))).toBeUndefined();
  });

  it('un recul positif ou nul est au-dessus du seuil', () => {
    expect(tierOf(d('0'))).toBeUndefined();
    expect(tierOf(d('0.4'))).toBeUndefined();
  });

  it('rend le palier le plus profond atteint, bornes incluses', () => {
    expect(tierOf(d('-0.2617'))?.toFixed()).toBe('-0.25');
    expect(tierOf(d('-0.3499'))?.toFixed()).toBe('-0.25');
    expect(tierOf(d('-0.35'))?.toFixed()).toBe('-0.35');
    expect(tierOf(d('-0.45'))?.toFixed()).toBe('-0.45');
    expect(tierOf(d('-0.55'))?.toFixed()).toBe('-0.55');
    expect(tierOf(d('-0.47'))?.toFixed()).toBe('-0.45');
  });

  it('ne se laisse pas tromper par une valeur a un cheveu de la borne', () => {
    expect(tierOf(d('-0.34999999999999999999999999'))?.toFixed()).toBe('-0.25');
    expect(tierOf(d('-0.24999999999999999999999999'))).toBeUndefined();
    expect(tierOf(d('-0.35000000000000000000000001'))?.toFixed()).toBe('-0.35');
  });

  it('le palier le plus profond est celui de -100 %, le recul le plus bas possible', () => {
    expect(tierOf(d('-1'))?.toFixed()).toBe('-0.95');
    expect(tierOf(d('-0.9501'))?.toFixed()).toBe('-0.95');
  });

  it('un recul sous -100 % est impossible : pas de palier, et surtout pas de boucle', () => {
    expect(tierOf(d('-1.0000001'))).toBeUndefined();
    expect(tierOf(d('-12.34'))).toBeUndefined();
    expect(tierOf(d('-1e19'))).toBeUndefined();
    expect(tierOf(d('-1e300'))).toBeUndefined();
  });

  it('un recul non fini ne donne rien', () => {
    expect(tierOf(new Decimal(NaN))).toBeUndefined();
    expect(tierOf(new Decimal(-Infinity))).toBeUndefined();
  });
});

describe('readSignaledTier (D4)', () => {
  it('relit un palier de la grille, sous forme de chaine, de nombre ou de Decimal', () => {
    expect(readSignaledTier('-0.25')?.toFixed()).toBe('-0.25');
    expect(readSignaledTier('-0.35')?.toFixed()).toBe('-0.35');
    expect(readSignaledTier(-0.45)?.toFixed()).toBe('-0.45');
    expect(readSignaledTier(d('-0.55'))?.toFixed()).toBe('-0.55');
  });

  it('une cle absente donne rien', () => {
    expect(readSignaledTier(undefined)).toBeUndefined();
    expect(readSignaledTier(null)).toBeUndefined();
  });

  it('-0.30, hors de la grille, donne rien', () => {
    expect(readSignaledTier('-0.30')).toBeUndefined();
  });

  it('un etat a un cheveu de la grille, arrondi par la soustraction, donne rien (D4)', () => {
    expect(readSignaledTier('-0.35000000000000000000000001')).toBeUndefined();
    expect(readSignaledTier('-0.44999999999999999999999999')).toBeUndefined();
    expect(readSignaledTier(d('-0.25000000000000000000000001'))).toBeUndefined();
  });

  it('un palier plus profond que celui de -100 % donne rien, sans boucle', () => {
    expect(readSignaledTier('-0.95')?.toFixed()).toBe('-0.95');
    expect(readSignaledTier('-1.05')).toBeUndefined();
    expect(readSignaledTier('-1e19')).toBeUndefined();
    expect(readSignaledTier(-1e300)).toBeUndefined();
  });

  it('+0.10 et -0.20, au-dessus du seuil, donnent rien', () => {
    expect(readSignaledTier('0.10')).toBeUndefined();
    expect(readSignaledTier('-0.20')).toBeUndefined();
  });

  it('NaN, non fini ou illisible donnent rien', () => {
    expect(readSignaledTier(NaN)).toBeUndefined();
    expect(readSignaledTier('NaN')).toBeUndefined();
    expect(readSignaledTier(-Infinity)).toBeUndefined();
    expect(readSignaledTier('Infinity')).toBeUndefined();
    expect(readSignaledTier('abc')).toBeUndefined();
    expect(readSignaledTier('')).toBeUndefined();
    expect(readSignaledTier({})).toBeUndefined();
    expect(readSignaledTier(true)).toBeUndefined();
  });
});

describe('decideDrawdownAlert', () => {
  it('S1 : -0.25 sans palier signale alerte au palier -0.25, sans palier precedent', () => {
    const decision = decideDrawdownAlert(undefined, d('-0.25'));
    expect(decision.kind).toBe('ALERT');
    if (decision.kind !== 'ALERT') return;
    expect(decision.tier.toFixed()).toBe('-0.25');
    expect(decision.previousTier).toBeUndefined();
    expect(after(decision)).toBe('-0.25');
  });

  it('S1 : -0.2499 et -0.24996 n alertent pas', () => {
    expect(decideDrawdownAlert(undefined, d('-0.2499')).kind).toBe('REARMED');
    expect(decideDrawdownAlert(undefined, d('-0.24996')).kind).toBe('REARMED');
  });

  it('S2 : -0.2617 et -0.3499 apres le palier -0.25 sont deja signales', () => {
    for (const value of ['-0.2617', '-0.3499']) {
      const decision = decideDrawdownAlert(d('-0.25'), d(value));
      expect(decision.kind).toBe('ALREADY_SIGNALED');
      if (decision.kind !== 'ALREADY_SIGNALED') return;
      expect(decision.tier.toFixed()).toBe('-0.25');
      expect(decision.nextTier.toFixed()).toBe('-0.35');
      expect(after(decision)).toBe('-0.25');
    }
  });

  it('S2 : -0.30 puis -0.36 apres le palier -0.35 sont deja signales (D1)', () => {
    for (const value of ['-0.30', '-0.36']) {
      const decision = decideDrawdownAlert(d('-0.35'), d(value));
      expect(decision.kind).toBe('ALREADY_SIGNALED');
      if (decision.kind !== 'ALREADY_SIGNALED') return;
      expect(decision.tier.toFixed()).toBe('-0.35');
      expect(decision.nextTier.toFixed()).toBe('-0.45');
      expect(after(decision)).toBe('-0.35');
    }
  });

  it('S3 : -0.35, -0.45 et -0.55 donnent chacun une alerte, avec le palier precedent', () => {
    const cases: readonly [string, string][] = [
      ['-0.25', '-0.35'],
      ['-0.35', '-0.45'],
      ['-0.45', '-0.55'],
    ];
    for (const [prior, value] of cases) {
      const decision = decideDrawdownAlert(d(prior), d(value));
      expect(decision.kind).toBe('ALERT');
      if (decision.kind !== 'ALERT') return;
      expect(decision.tier.toFixed()).toBe(value);
      expect(decision.previousTier?.toFixed()).toBe(prior);
      expect(after(decision)).toBe(value);
    }
  });

  it('S3 : le saut de -0.20 a -0.47 donne une seule alerte, au palier -0.45', () => {
    const veille = decideDrawdownAlert(undefined, d('-0.20'));
    expect(veille.kind).toBe('REARMED');
    const saut = decideDrawdownAlert(veille.signaledAfter, d('-0.47'));
    expect(saut.kind).toBe('ALERT');
    if (saut.kind !== 'ALERT') return;
    expect(saut.tier.toFixed()).toBe('-0.45');
    expect(saut.previousTier).toBeUndefined();

    const suite = decideDrawdownAlert(saut.signaledAfter, d('-0.50'));
    expect(suite.kind).toBe('ALREADY_SIGNALED');
    if (suite.kind !== 'ALREADY_SIGNALED') return;
    expect(suite.nextTier.toFixed()).toBe('-0.55');

    const palier = decideDrawdownAlert(suite.signaledAfter, d('-0.55'));
    expect(palier.kind).toBe('ALERT');
  });

  it('un saut de plusieurs paliers depuis un palier signale garde ce palier en precedent', () => {
    const decision = decideDrawdownAlert(d('-0.25'), d('-0.57'));
    expect(decision.kind).toBe('ALERT');
    if (decision.kind !== 'ALERT') return;
    expect(decision.tier.toFixed()).toBe('-0.55');
    expect(decision.previousTier?.toFixed()).toBe('-0.25');
  });

  it('S4 : -0.2499 rearme, puis -0.25 re-signale au palier -0.25', () => {
    const rearme = decideDrawdownAlert(d('-0.35'), d('-0.2499'));
    expect(rearme.kind).toBe('REARMED');
    expect(after(rearme)).toBeUndefined();

    const resignale = decideDrawdownAlert(rearme.signaledAfter, d('-0.25'));
    expect(resignale.kind).toBe('ALERT');
    if (resignale.kind !== 'ALERT') return;
    expect(resignale.tier.toFixed()).toBe('-0.25');
    expect(resignale.previousTier).toBeUndefined();
  });

  it('S4 et D5 : un recul indisponible garde le palier signale, sans alerte ni rearmement', () => {
    const decision = decideDrawdownAlert(d('-0.35'), undefined);
    expect(decision.kind).toBe('UNKNOWN');
    expect(after(decision)).toBe('-0.35');
    expect(decideDrawdownAlert(undefined, undefined).signaledAfter).toBeUndefined();
  });

  it('un recul sous -100 % est impossible : traite comme indisponible, prior conserve', () => {
    for (const drawdown of ['-1.0000001', '-1.5', '-12.34', '-1e19', '-1e300']) {
      const decision = decideDrawdownAlert(d('-0.35'), d(drawdown));
      expect([drawdown, decision.kind, after(decision)]).toEqual([drawdown, 'UNKNOWN', '-0.35']);
    }
    expect(decideDrawdownAlert(undefined, d('-1e19'))).toEqual({
      kind: 'UNKNOWN',
      signaledAfter: undefined,
    });
  });

  it('un recul de -100 % pile est possible : alerte au palier -0.95', () => {
    const decision = decideDrawdownAlert(undefined, d('-1'));
    expect([decision.kind, after(decision)]).toEqual(['ALERT', '-0.95']);
  });

  it('D5 : un recul non fini est traite comme indisponible, pas comme 0', () => {
    expect(decideDrawdownAlert(d('-0.25'), new Decimal(NaN)).kind).toBe('UNKNOWN');
    expect(decideDrawdownAlert(d('-0.25'), new Decimal(-Infinity)).kind).toBe('UNKNOWN');
  });

  it('D4 : un second run du meme jour, avec le meme etat lu, rend la meme decision', () => {
    const premier = decideDrawdownAlert(undefined, d('-0.47'));
    const second = decideDrawdownAlert(undefined, d('-0.47'));
    expect(second).toEqual(premier);
  });

  it('D1 : -0.36 -> -0.30 -> -0.36 ne re-signale pas dans l episode', () => {
    const j1 = decideDrawdownAlert(undefined, d('-0.36'));
    expect(j1.kind).toBe('ALERT');
    const j2 = decideDrawdownAlert(j1.signaledAfter, d('-0.30'));
    expect(j2.kind).toBe('ALREADY_SIGNALED');
    const j3 = decideDrawdownAlert(j2.signaledAfter, d('-0.36'));
    expect(j3.kind).toBe('ALREADY_SIGNALED');
    expect(after(j3)).toBe('-0.35');
  });
});

describe("l'exemple J1 a J11 de l'epic, joue comme un pli", () => {
  const JOURS: readonly {
    readonly jour: string;
    readonly drawdown: string | undefined;
    readonly kind: DrawdownAlertDecision['kind'];
    readonly signaledAfter: string | undefined;
  }[] = [
    { jour: 'J1', drawdown: undefined, kind: 'UNKNOWN', signaledAfter: undefined },
    { jour: 'J2', drawdown: '-0.2499', kind: 'REARMED', signaledAfter: undefined },
    { jour: 'J3', drawdown: '-0.25', kind: 'ALERT', signaledAfter: '-0.25' },
    { jour: 'J4', drawdown: '-0.2617', kind: 'ALREADY_SIGNALED', signaledAfter: '-0.25' },
    { jour: 'J5', drawdown: '-0.35', kind: 'ALERT', signaledAfter: '-0.35' },
    { jour: 'J6', drawdown: '-0.30', kind: 'ALREADY_SIGNALED', signaledAfter: '-0.35' },
    { jour: 'J7', drawdown: '-0.36', kind: 'ALREADY_SIGNALED', signaledAfter: '-0.35' },
    { jour: 'J8', drawdown: undefined, kind: 'UNKNOWN', signaledAfter: '-0.35' },
    { jour: 'J9', drawdown: '-0.24', kind: 'REARMED', signaledAfter: undefined },
    { jour: 'J10', drawdown: '-0.47', kind: 'ALERT', signaledAfter: '-0.45' },
    { jour: 'J11', drawdown: '-0.55', kind: 'ALERT', signaledAfter: '-0.55' },
  ];

  it('chaque jour rend la decision et le palier signale du tableau', () => {
    let prior: Decimal | undefined;
    for (const jour of JOURS) {
      const decision = decideDrawdownAlert(
        prior,
        jour.drawdown === undefined ? undefined : d(jour.drawdown),
      );
      expect([jour.jour, decision.kind, after(decision)]).toEqual([
        jour.jour,
        jour.kind,
        jour.signaledAfter,
      ]);
      prior = decision.signaledAfter;
    }
  });

  it('J10 bis : un second run le meme jour relit le meme etat et ne fait pas avancer', () => {
    const avantJ10 = undefined;
    const premier = decideDrawdownAlert(avantJ10, d('-0.47'));
    const second = decideDrawdownAlert(avantJ10, d('-0.47'));
    expect(second).toEqual(premier);
    expect(after(second)).toBe('-0.45');
  });
});

describe('proprietes', () => {
  /** Un recul en millioniemes, de -100 % a +50 %, sans passer par un flottant. */
  const drawdownArb = fc
    .integer({ min: -1_000_000, max: 500_000 })
    .map((n) => new Decimal(n).div(1_000_000));

  const underThresholdArb = fc
    .integer({ min: -1_000_000, max: -250_000 })
    .map((n) => new Decimal(n).div(1_000_000));

  it('le palier est sur la grille seuil - k x pas et au plus egal au seuil', () => {
    fc.assert(
      fc.property(underThresholdArb, (drawdown) => {
        const tier = tierOf(drawdown);
        expect(tier).toBeDefined();
        if (tier === undefined) return;
        expect(tier.lte(DRAWDOWN_ALERT_THRESHOLD)).toBe(true);
        const k = DRAWDOWN_ALERT_THRESHOLD.minus(tier).div(DRAWDOWN_ALERT_STEP);
        expect(k.isInteger()).toBe(true);
        expect(k.gte(0)).toBe(true);
      }),
    );
  });

  it('tier - pas < drawdown <= tier', () => {
    fc.assert(
      fc.property(underThresholdArb, (drawdown) => {
        const tier = tierOf(drawdown);
        if (tier === undefined) throw new Error('un recul sous le seuil a un palier');
        expect(drawdown.lte(tier)).toBe(true);
        expect(tier.minus(DRAWDOWN_ALERT_STEP).lt(drawdown)).toBe(true);
      }),
    );
  });

  it('au-dessus du seuil, il n y a pas de palier', () => {
    fc.assert(
      fc.property(drawdownArb, (drawdown) => {
        expect(tierOf(drawdown) === undefined).toBe(drawdown.gt(DRAWDOWN_ALERT_THRESHOLD));
      }),
    );
  });

  it('un palier relu depuis son ecriture est le meme palier', () => {
    fc.assert(
      fc.property(underThresholdArb, (drawdown) => {
        const tier = tierOf(drawdown);
        expect(readSignaledTier(tier?.toFixed())?.eq(tier ?? NaN)).toBe(true);
      }),
    );
  });

  it('le palier signale ne remonte jamais dans un episode', () => {
    fc.assert(
      fc.property(fc.array(underThresholdArb, { minLength: 1, maxLength: 30 }), (jours) => {
        let prior: Decimal | undefined;
        for (const drawdown of jours) {
          const decision = decideDrawdownAlert(prior, drawdown);
          const next = decision.signaledAfter;
          expect(next).toBeDefined();
          if (next === undefined) return;
          if (prior !== undefined) expect(next.lte(prior)).toBe(true);
          if (decision.kind === 'ALERT') expect(decision.tier.eq(next)).toBe(true);
          prior = next;
        }
      }),
    );
  });

  it('une alerte est toujours plus profonde que le palier precedent', () => {
    fc.assert(
      fc.property(
        fc.option(underThresholdArb.map((v) => tierOf(v)), { nil: undefined }),
        drawdownArb,
        (prior, drawdown) => {
          const decision = decideDrawdownAlert(prior, drawdown);
          if (decision.kind !== 'ALERT') return;
          if (prior !== undefined) expect(decision.tier.lt(prior)).toBe(true);
          expect(decision.previousTier).toEqual(prior);
        },
      ),
    );
  });
});
