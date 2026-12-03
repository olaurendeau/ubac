import { Decimal } from 'decimal.js';

/**
 * Regle des paliers de l'alerte drawdown (epic #122). Pure : un recul et le
 * palier deja signale entrent, une decision sort. Elle ne lit ni n'ecrit
 * l'etat — c'est l'affaire de l'appelant — et ne change rien a la decision de
 * production (§6.1 : le drawdown n'est qu'une alerte).
 *
 * Le recul et les paliers sont des `Decimal`, jamais des `number`. Un recul
 * `undefined` veut dire « indisponible » : il n'est jamais lu comme 0.
 *
 * L'episode court du franchissement du seuil jusqu'a la remontee au-dessus de
 * lui. Dans l'episode, le palier signale ne remonte jamais : un palier deja
 * signale ne l'est plus, meme apres un rebond (D1).
 */

/** Seuil du §6, borne incluse : le recul est au seuil ou en dessous. */
export const DRAWDOWN_ALERT_THRESHOLD = new Decimal('-0.25');

/** Pas des paliers plus profonds : -35 %, -45 %, -55 %… jusqu'a -95 %, ou `DRAWDOWN_FLOOR` arrete la grille. */
export const DRAWDOWN_ALERT_STEP = new Decimal('0.10');

/**
 * Le recul le plus bas possible : -100 %. Au-dela, la valeur n'a pas de sens
 * (on ne perd pas plus que tout) : elle est inconnue, jamais un palier.
 */
export const DRAWDOWN_FLOOR = new Decimal(-1);

/**
 * Le palier le plus profond atteint, ou rien au-dessus du seuil. Les paliers
 * sont `seuil - k x pas`, `k >= 0`, et `k <= 7` puisque le recul ne descend pas
 * sous -100 %. Comparaison sur la valeur exacte, bornes incluses (D2) : -0.25
 * est au palier, -0.24996 n'y est pas, quel que soit l'arrondi qu'on en
 * affiche. Un recul non fini, ou sous -100 %, ne donne rien : le calcul reste
 * borne, il ne boucle jamais.
 */
export function tierOf(drawdown: Decimal): Decimal | undefined {
  if (!drawdown.isFinite() || drawdown.lt(DRAWDOWN_FLOOR)) return undefined;
  return gridTier(drawdown);
}

/** Le palier de la grille pour un recul fini, sans borne basse : l'appelant la garantit. */
function gridTier(drawdown: Decimal): Decimal | undefined {
  if (drawdown.gt(DRAWDOWN_ALERT_THRESHOLD)) return undefined;
  // L'estimation par division entiere peut etre fausse de un palier : la
  // soustraction arrondit a la precision de travail, donc une valeur a un
  // cheveu de la borne bascule. Seules les comparaisons sont exactes : on
  // corrige l'estimation avec elles, de un palier au plus.
  let depth = DRAWDOWN_ALERT_THRESHOLD.minus(drawdown).divToInt(DRAWDOWN_ALERT_STEP);
  while (tierAt(depth).lt(drawdown)) depth = depth.minus(1);
  while (tierAt(depth.plus(1)).gte(drawdown)) depth = depth.plus(1);
  return tierAt(depth);
}

function tierAt(depth: Decimal): Decimal {
  return DRAWDOWN_ALERT_THRESHOLD.minus(depth.times(DRAWDOWN_ALERT_STEP));
}

/**
 * Relit un palier stocke : un palier de la grille, ou rien s'il est absent ou
 * illisible (D4) — non fini, au-dessus du seuil, hors de la grille. Un etat
 * illisible vaut « rien signale » : au pire une alerte doublee, jamais perdue.
 */
export function readSignaledTier(value: unknown): Decimal | undefined {
  let tier: Decimal;
  if (value instanceof Decimal) tier = value;
  else if (typeof value === 'string' && value.trim() !== '') tier = parse(value);
  else if (typeof value === 'number') tier = parse(value);
  else return undefined;
  // Le palier le plus profond possible est celui du recul de -100 %. Au-dela,
  // ou hors de la grille, l'etat est illisible. On compare au palier que la
  // regle rendrait pour cette valeur : une valeur a un cheveu de la grille,
  // que l'arrondi de la soustraction laisserait passer, n'y est pas.
  const deepest = tierOf(DRAWDOWN_FLOOR);
  if (!tier.isFinite() || deepest === undefined || tier.lt(deepest)) return undefined;
  return gridTier(tier)?.eq(tier) === true ? tier : undefined;
}

function parse(value: string | number): Decimal {
  try {
    return new Decimal(value);
  } catch {
    return new Decimal(NaN);
  }
}

/**
 * Les quatre issues. Chacune porte `signaledAfter`, le palier a stocker apres
 * le run (`undefined` : rien signale).
 */
export type DrawdownAlertDecision =
  /**
   * Palier atteint plus profond que `prior`, ou `prior` absent. `previousTier`
   * est `prior`. Un saut de plusieurs paliers ne donne qu'une alerte, au palier
   * le plus profond (D3).
   */
  | {
      readonly kind: 'ALERT';
      readonly tier: Decimal;
      readonly previousTier: Decimal | undefined;
      readonly signaledAfter: Decimal;
    }
  /** Sous le seuil, sans nouveau palier : `tier` est `prior`, `nextTier` le suivant (D1). */
  | {
      readonly kind: 'ALREADY_SIGNALED';
      readonly tier: Decimal;
      readonly nextTier: Decimal;
      readonly signaledAfter: Decimal;
    }
  /** Au-dessus du seuil : l'episode est clos, rien n'est plus signale (S4). */
  | { readonly kind: 'REARMED'; readonly signaledAfter: undefined }
  /** Recul indisponible, non fini ou sous -100 % : ni alerte ni rearmement, `prior` est conserve (D5). */
  | { readonly kind: 'UNKNOWN'; readonly signaledAfter: Decimal | undefined };

/**
 * Decide du jour : `prior` est le palier signale lu en entree (voir
 * `readSignaledTier`), `drawdown` le recul du jour, `undefined` s'il est
 * indisponible ; un recul non fini ou sous -100 % l'est aussi (D5). Deux appels avec les memes entrees rendent la meme decision :
 * un second run du meme jour ne fait pas avancer l'etat (D4).
 */
export function decideDrawdownAlert(
  prior: Decimal | undefined,
  drawdown: Decimal | undefined,
): DrawdownAlertDecision {
  if (drawdown === undefined || !drawdown.isFinite() || drawdown.lt(DRAWDOWN_FLOOR)) {
    return { kind: 'UNKNOWN', signaledAfter: prior };
  }
  const tier = tierOf(drawdown);
  if (tier === undefined) return { kind: 'REARMED', signaledAfter: undefined };
  if (prior === undefined || tier.lt(prior)) {
    return { kind: 'ALERT', tier, previousTier: prior, signaledAfter: tier };
  }
  return {
    kind: 'ALREADY_SIGNALED',
    tier: prior,
    nextTier: prior.minus(DRAWDOWN_ALERT_STEP),
    signaledAfter: prior,
  };
}
