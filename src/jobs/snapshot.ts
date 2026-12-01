import { Decimal } from 'decimal.js';

import type { SnapshotRecord, SnapshotToRecord } from '../adapters/db.js';
import type { DailyCandle } from '../adapters/market.js';
import type {
  MarketDay,
  Return,
  SeriesIssue,
  SharpeGap,
  SharpeIssue,
  SubPeriodIssue,
  ValueSeries,
} from '../core/benchmark.js';
import {
  HOLD_50_50,
  HOLD_BTC,
  holdSeries,
  maxDrawdown,
  rollingSharpe,
  SHARPE_WINDOW,
  timeWeightedReturn,
} from '../core/benchmark.js';
import {
  DRAWDOWN_ALERT_THRESHOLD,
  DRAWDOWN_FLOOR,
  decideDrawdownAlert,
  readSignaledTier,
} from '../core/drawdown-alert.js';
import type { DrawdownAlertDecision } from '../core/drawdown-alert.js';
import type { Holdings, PricedAsset, Prices } from '../core/portfolio.js';
import type { IsoDate, UsdcAmount, Weights } from '../core/types.js';

/**
 * L'etape 7 du §8 — **benchmarks et photo du jour** — et la regle d'alerte
 * au drawdown du §6. Ce module ne touche pas la base : il rend la photo a
 * ecrire, `daily.ts` l'ecrit.
 *
 * Aucune metrique n'est calculee ici. Les cinq de `src/core/benchmark.ts` — hold
 * BTC, hold 50/50, TWR, max drawdown, Sharpe glissant — sont appelees telles
 * quelles, y compris pour le rendement de sous-periode du chainage, qui passe
 * par `timeWeightedReturn` sur les deux clotures qui le bornent plutot que par
 * une division ecrite ici : la convention d'ordre des flux est celle du noyau et
 * la recopier la ferait deriver.
 *
 * Six proprietes gouvernent ce fichier.
 *
 * 1. **Le drawdown se mesure sur l'indice de croissance, pas sur la valeur en
 *    USDC**, pour le motif que `maxDrawdown` donne deja : un retrait de la
 *    moitie du portefeuille creuse la valeur de 50 % sans qu'aucun prix n'ait
 *    bouge, et le seuil du §6 alerterait sur un virement sortant. L'indice part
 *    de 1 a la premiere photo et ne bouge que des rendements, flux exclus.
 * 2. **La fenetre est l'historique entier.** Ni 90 jours ni 200 : un drawdown
 *    qui oublie son plus haut n'est pas un drawdown. La source est donc **la
 *    serie des snapshots passes**, seul enregistrement de la valeur du
 *    portefeuille que le depot possede.
 * 3. **Cette serie est portee, pas relue.** `UbacDatabase` n'expose que
 *    `latestSnapshot()` : la tete de la serie, pas la serie. Chaque photo porte
 *    donc dans `benchmarks` les deux seuls nombres dont la suivante a besoin,
 *    l'indice et son plus-haut. C'est la serie condensee sans perte —
 *    `peak(t) = max(peak(t-1), index(t))` est un maximum courant — et le prix de
 *    ce choix est la propriete suivante.
 * 4. **Une photo par jour, et seulement si la precedente lui est anterieure.**
 *    Le maximum est idempotent, le produit ne l'est pas : rechainer l'indice sur
 *    une photo du jour deja prise compterait deux fois le rendement du jour. Un
 *    second run du meme jour ne reecrit donc rien et **relit** le drawdown que
 *    la photo porte, ce qui lui fait alerter comme le premier. Le palier signale
 *    suit la meme regle : la photo porte le palier d'apres le run et celui
 *    d'entree, et le second run relit ce dernier (epic #122). Un rejeu d'un
 *    jour anterieur a une photo existante ne reecrit rien non plus : les photos
 *    posterieures ont ete chainees sur l'ancienne valeur. Compromis assume —
 *    entre une photo legerement perimee et un indice faux, la photo.
 * 5. **Le premier run n'a pas de drawdown et ne le remplace pas par zero.** La
 *    cle `portfolio_drawdown` est **absente**, et son absence est ce qui
 *    enregistre l'indisponibilite. Un zero se lirait « tout va bien » et ce
 *    serait faux ; c'est le choix du Sharpe 90 j de la phase 0, `UNDEFINED` sur
 *    les 89 premiers jours. Consequence : un drawdown indisponible n'alerte
 *    pas — la regle dit « un drawdown de 25 % alerte », inconnu n'est pas 25 %.
 * 6. **Les courbes d'ombre `ladder` et `dca` du §4 ne sont pas ecrites.** En
 *    phase 1 aucune strategie ne place d'ordre : les trois portefeuilles simules
 *    seraient le portefeuille reel au centime pres, et trois courbes identiques
 *    feraient lire une comparaison la ou il n'y en a aucune. Les cles sont
 *    absentes, pas nulles ; le rejeu historique reste l'endroit ou ces deux
 *    strategies se comparent.
 */

// --- Les cles de `snapshots.benchmarks` -------------------------------------

/** Le suffixe suit la fenetre du noyau : la changer ne peut pas oublier la cle. */
const SHARPE_SUFFIX = `sharpe_${String(SHARPE_WINDOW)}d`;

/**
 * Les trois cles d'un hold, derivees d'un seul prefixe. Les ecrire deux fois —
 * ici pour le lecteur, dans le calcul pour la valeur — les ferait deriver.
 */
export interface HoldKeys {
  readonly label: string;
  readonly twr: string;
  readonly maxDrawdown: string;
  readonly sharpe: string;
}

const holdKeys = (label: string): HoldKeys => ({
  label,
  twr: `${label}_twr`,
  maxDrawdown: `${label}_max_drawdown`,
  sharpe: `${label}_${SHARPE_SUFFIX}`,
});

export const HOLD_BTC_KEYS = holdKeys('hold_btc');
export const HOLD_5050_KEYS = holdKeys('hold_5050');

export const PORTFOLIO_KEYS = {
  /** Indice de croissance du portefeuille, 1 a la premiere photo. */
  index: 'portfolio_twr_index',
  /** Plus-haut de cet indice : maximum courant, jamais reinitialise. */
  peak: 'portfolio_twr_peak',
  /** Recul depuis ce plus-haut, negatif ou nul. **Absent** quand il n'existe pas. */
  drawdown: 'portfolio_drawdown',
  /**
   * Le palier le plus profond signale dans l'episode, **apres** ce run (epic
   * #122). **Absente**, elle vaut « rien signale » : c'est aussi l'etat du jour
   * du deploiement.
   */
  signaledTier: 'portfolio_drawdown_signaled_tier',
  /**
   * Le palier signale **a l'entree** du run : celui que la regle a lu pour
   * decider. Seul un second run du meme jour le relit, pour rejouer la meme
   * decision (D4). Absente quand rien n'etait signale a l'entree.
   */
  priorTier: 'portfolio_drawdown_prior_tier',
} as const;

/**
 * Une metrique que le noyau n'a pas pu rendre. Sa cle manque dans `benchmarks`
 * et le motif remonte ici : une absence sans motif serait indistinguable d'un
 * oubli, et le lot des alertes n'aurait rien a dire.
 */
export interface BenchmarkGap {
  readonly key: string;
  readonly code: SeriesIssue | SharpeIssue | SharpeGap | DrawdownGap | 'HISTORY_MISALIGNED';
  readonly reason: string;
}

// --- Les deux benchmarks hold -----------------------------------------------

/**
 * Capital de reference des deux hold : **1 USDC, et aucun flux**. Le TWR est
 * invariant d'echelle sur une serie sans flux, donc ce 1 ne choisit rien. Le
 * capital reel demanderait la valeur du portefeuille au premier jour de la
 * fenetre, que le depot n'a pas, et le melanger a des flux reels donnerait une
 * courbe qui n'est le hold de personne.
 */
const HOLD_CAPITAL = new Decimal(1) as UsdcAmount;

/**
 * Les jours de la fenetre, apparies par indice. Deux series de longueurs ou de
 * dates differentes ne se recollent pas : apparier au plus court ferait taire un
 * trou d'un cote. L'adapter refuse deja une serie trouee ; ce garde tient le
 * port, pas l'adapter.
 */
function marketDays(
  history: Readonly<Record<PricedAsset, readonly DailyCandle[]>>,
): { readonly days: readonly MarketDay[] } | { readonly gap: BenchmarkGap } {
  const { BTC, ETH } = history;
  const desaccord = (reason: string) => ({
    gap: { key: 'hold_*', code: 'HISTORY_MISALIGNED', reason } as const,
  });
  if (BTC.length !== ETH.length) {
    return desaccord(`${String(BTC.length)} jours cote BTC contre ${String(ETH.length)} cote ETH`);
  }
  const days: MarketDay[] = [];
  for (const [index, btc] of BTC.entries()) {
    /*
     * `eth === undefined` est **inatteignable** : le controle de longueur
     * ci-dessus l'a deja exclu. Il reste parce que l'indexation d'un tableau
     * rend `T | undefined` et qu'une assertion non nulle mentirait sur ce que
     * le type sait. Declare, pas masque.
     */
    const eth = ETH[index];
    if (eth === undefined || eth.date !== btc.date) {
      return desaccord(`jour ${String(index)} : ${btc.date} cote BTC, ${eth?.date ?? 'rien'} cote ETH`);
    }
    const prices: Prices = { BTC: btc.close, ETH: eth.close };
    days.push({ date: btc.date, prices });
  }
  return { days };
}

/** TWR, max drawdown et dernier Sharpe glissant d'un hold, dans `values` et `gaps`. */
function holdMetrics(
  keys: HoldKeys,
  allocation: Weights,
  days: readonly MarketDay[],
  values: Record<string, Decimal>,
  gaps: BenchmarkGap[],
): void {
  const serie = holdSeries(allocation, { days, cashFlows: [], initialCapital: HOLD_CAPITAL });
  if (serie.status === 'REJECTED') {
    gaps.push({ key: `${keys.label}_*`, code: serie.code, reason: serie.reason });
    return;
  }

  const twr = timeWeightedReturn(serie.series);
  if (twr.status === 'COMPUTED') values[keys.twr] = twr.twr;
  else gaps.push({ key: keys.twr, code: twr.code, reason: twr.reason });

  const recul = maxDrawdown(serie.series);
  if (recul.status === 'COMPUTED') values[keys.maxDrawdown] = recul.maxDrawdown;
  else gaps.push({ key: keys.maxDrawdown, code: recul.code, reason: recul.reason });

  const sharpe = rollingSharpe(serie.series);
  if (sharpe.status === 'REJECTED') {
    gaps.push({ key: keys.sharpe, code: sharpe.code, reason: sharpe.reason });
    return;
  }
  /* Le point du jour, pas la serie : une colonne de photo porte une valeur. */
  const dernier = sharpe.points[sharpe.points.length - 1];
  if (dernier?.status === 'DEFINED') values[keys.sharpe] = dernier.sharpe;
  else {
    gaps.push({
      key: keys.sharpe,
      /* Meme motif : `rollingSharpe` rend au moins un point des qu'il ne refuse pas. */
      code: dernier?.code ?? 'NO_SUB_PERIOD',
      reason: `Sharpe du dernier jour indisponible : la fenetre de ${String(SHARPE_WINDOW)} rendements n'est pas pleine, ou sa volatilite est nulle`,
    });
  }
}

// --- Le drawdown du portefeuille --------------------------------------------

const ONE = new Decimal(1);
const ZERO_USDC = new Decimal(0) as UsdcAmount;

/** L'indice de croissance et son plus-haut, tels qu'une photo les porte. */
export interface CarriedIndex {
  readonly index: Decimal;
  readonly peak: Decimal;
}

/** Origine de la chaine : le premier jour vaut 1 et est son propre sommet. */
const INCEPTION: CarriedIndex = { index: ONE, peak: ONE };

export type DrawdownGap =
  | 'NO_PREVIOUS_SNAPSHOT'
  | 'SNAPSHOT_NOT_ANTERIOR'
  | 'MALFORMED_CARRIED_INDEX'
  | 'FLOW_EXCEEDS_VALUE'
  | SubPeriodIssue;

export type DrawdownState =
  | {
      readonly status: 'COMPUTED';
      /** Negatif ou nul : -0.27 se lit « 27 % perdus depuis le plus haut ». */
      readonly drawdown: Return;
      readonly carried: CarriedIndex;
    }
  | { readonly status: 'UNAVAILABLE'; readonly code: DrawdownGap; readonly reason: string };

/** Un flux tel que la base le rend, reduit a ce que le chainage regarde. */
export interface FlowInstant {
  readonly occurredAt: Date;
  readonly amount: UsdcAmount;
}

const asReturn = (value: Decimal): Return => value as Return;

/**
 * Flux nets tombes **apres** la photo precedente et **au plus tard** a l'instant
 * du run. Les deux bornes comptent : l'ouverte exclut ce que la valeur de la
 * photo precedente contenait deja, la fermee un flux post-date qui n'a pas
 * encore touche les soldes lus. Des instants, pas des jours : comparer des jours
 * ferait passer un apport de 18 h pour anterieur a la photo de 7 h du meme jour.
 *
 * **Exporte pour la reconciliation**, qui lit la meme fenetre pour dire si un
 * ecart de la ligne USDC est explique par les flux enregistres (CV15) : une
 * fenetre, un predicat. Une copie deriverait, et c'est celle qui n'a pas de
 * sonde qui gagnerait.
 */
export function netFlow(flows: readonly FlowInstant[], after: Date, until: Date): UsdcAmount {
  return flows
    .filter((flux) => flux.occurredAt > after && flux.occurredAt <= until)
    .reduce<Decimal>((acc, flux) => acc.plus(flux.amount), new Decimal(0)) as UsdcAmount;
}

/** L'indice porte par une photo. Une photo sans indice lisible n'en fournit pas. */
function carriedFrom(snapshot: SnapshotRecord): CarriedIndex | undefined {
  const index = snapshot.benchmarks[PORTFOLIO_KEYS.index];
  const peak = snapshot.benchmarks[PORTFOLIO_KEYS.peak];
  if (index === undefined || peak === undefined) return undefined;
  if (!index.isFinite() || !peak.isFinite() || index.lte(0) || peak.lte(0)) return undefined;
  return { index, peak };
}

interface ChainInput {
  readonly runDate: IsoDate;
  readonly runInstant: Date;
  readonly totalValue: UsdcAmount;
  readonly previous: SnapshotRecord;
  readonly flows: readonly FlowInstant[];
}

/** Prolonge la chaine d'un jour, a partir d'une photo strictement anterieure. */
function chain(input: ChainInput): DrawdownState {
  const { previous } = input;
  const porte = carriedFrom(previous);
  if (porte === undefined) {
    return {
      status: 'UNAVAILABLE',
      code: 'MALFORMED_CARRIED_INDEX',
      reason: `photo du ${previous.runDate} sans indice de croissance lisible : repartir de 1 effacerait le sommet historique, donc le drawdown n'est pas rendu.`,
    };
  }

  const net = netFlow(input.flows, previous.createdAt, input.runInstant);
  const valueBeforeFlow = input.totalValue.minus(net) as UsdcAmount;
  if (valueBeforeFlow.lte(0)) {
    return {
      status: 'UNAVAILABLE',
      code: 'FLOW_EXCEEDS_VALUE',
      reason: `valeur du jour a ${input.totalValue.toString()} USDC pour ${net.toString()} USDC de flux depuis la photo du ${previous.runDate} : la sous-periode se fermerait sur un portefeuille negatif ou nul.`,
    };
  }

  const serie: ValueSeries = [
    {
      date: previous.runDate,
      valueBeforeFlow: previous.totalValueUsdc,
      flow: ZERO_USDC,
      valueAfterFlow: previous.totalValueUsdc,
    },
    { date: input.runDate, valueBeforeFlow, flow: net, valueAfterFlow: input.totalValue },
  ];

  const periode = timeWeightedReturn(serie);
  if (periode.status === 'REJECTED') {
    return { status: 'UNAVAILABLE', code: periode.code, reason: periode.reason };
  }

  const index = porte.index.mul(periode.twr.plus(1));
  const carried: CarriedIndex = { index, peak: Decimal.max(porte.peak, index) };
  return { status: 'COMPUTED', drawdown: asReturn(index.div(carried.peak).minus(1)), carried };
}

/**
 * La photo du jour existe deja, ou une plus recente existe : la chaine ne se
 * reprend pas par le milieu. Dans le premier cas on relit ce que la photo du
 * jour porte — c'est ce qui fait que deux runs du meme jour alertent
 * pareil —, dans le second on declare l'indisponibilite.
 */
function storedState(previous: SnapshotRecord, runDate: IsoDate): DrawdownState {
  if (previous.runDate > runDate) {
    return {
      status: 'UNAVAILABLE',
      code: 'SNAPSHOT_NOT_ANTERIOR',
      reason: `la photo la plus recente est du ${previous.runDate}, posterieure au run du ${runDate} : le rejeu d'un jour ancien ne relit pas la chaine par le milieu.`,
    };
  }

  const stocke = previous.benchmarks[PORTFOLIO_KEYS.drawdown];
  const carried = carriedFrom(previous);
  if (stocke === undefined || carried === undefined) {
    return {
      status: 'UNAVAILABLE',
      /* L'absence de la cle EST l'enregistrement de l'indisponibilite. */
      code: 'NO_PREVIOUS_SNAPSHOT',
      reason: `la photo du ${runDate} porte deja l'absence de drawdown : le run qui l'a posee n'avait pas de photo anterieure.`,
    };
  }
  return { status: 'COMPUTED', drawdown: asReturn(stocke), carried };
}

// --- L'alerte de drawdown du §6 ----------------------------------------------

/**
 * Seuil du §6 : « un drawdown de 25 % declenche une alerte ». Borne **incluse** —
 * la spec dit « de 25 % », pas « de plus de 25 % ». C'est l'inverse du seuil de
 * reconciliation, ou 1 % pile passe ; les deux cotes de celui-ci sont sondes.
 *
 * Decision du 2026-11-21 (§6.1 de la spec) : ce seuil ne suspend plus rien. Un
 * plongeon est une opportunite, c'est la que le rebalancement doit continuer
 * d'acheter. Il reste une alerte, et la decision de sortir reste humaine.
 *
 * Defini dans le noyau (`core/drawdown-alert.ts`, avec la regle des paliers) et
 * re-exporte ici : une seule definition, les imports existants restent valables.
 */
export { DRAWDOWN_ALERT_THRESHOLD };

/**
 * Marqueur en tete du texte de l'alerte, du rapport et du journal du run. Il
 * rend lisible que le seuil est atteint un jour ou la production decide
 * pourtant normalement.
 */
export const DRAWDOWN_ALERT_MARKER = 'ALERTE_DRAWDOWN';

/**
 * Les trois jours possibles de l'alerte (epic #122) :
 * - `ACTIVE` : un jour d'alerte, au franchissement du seuil ou a un nouveau
 *   palier. `previousTier` est le palier signale a l'entree, absent s'il n'y en
 *   avait pas. `sameDayReread` : un second run du meme jour rejoue la decision
 *   du premier, qui a deja pu alerter.
 * - `SIGNALED` : sous le seuil, sans nouveau palier : deja signale. `tier` est le
 *   palier signale, `nextTier` le suivant, `mention` la ligne discrete du corps.
 * - `INACTIVE` : au-dessus du seuil, ou recul indisponible.
 */
export type DrawdownAlert =
  | {
      readonly status: 'ACTIVE';
      readonly drawdown: Return;
      readonly tier: Decimal;
      readonly previousTier?: Decimal;
      readonly sameDayReread: boolean;
      readonly reason: string;
    }
  | {
      readonly status: 'SIGNALED';
      readonly drawdown: Return;
      readonly tier: Decimal;
      readonly nextTier: Decimal;
      readonly mention: string;
    }
  | { readonly status: 'INACTIVE' };

const pct = (value: Decimal): string => `${value.times(100).toFixed(2)} %`;
/** Un palier ou le seuil, sans decimales : ce sont des multiples de 5 points. */
const palierPct = (value: Decimal): string => `${value.times(100).toFixed(0)} %`;

/**
 * Le palier signale que la photo precedente porte pour ce run. Une photo d'un
 * jour anterieur donne le palier signale **apres** son run ; la photo du jour
 * donne celui qu'elle avait lu **a l'entree**, pour que deux runs du meme jour
 * decident pareil. Une cle absente ou illisible vaut « rien signale ».
 */
function priorTierOf(previous: SnapshotRecord | undefined, runDate: IsoDate): Decimal | undefined {
  if (previous === undefined) return undefined;
  const cle = previous.runDate === runDate ? PORTFOLIO_KEYS.priorTier : PORTFOLIO_KEYS.signaledTier;
  return readSignaledTier(previous.benchmarks[cle]);
}

/**
 * L'alerte ne change **aucune decision** : la production appelle `decide()` comme
 * un jour sans alerte, les ombres aussi. Elle n'est portee que par le rapport,
 * l'alerte push et le journal du run. La regle des paliers est celle du noyau ;
 * ici on ne fait que la nourrir et la mettre en mots.
 */
function drawdownAlertOf(
  drawdown: DrawdownState,
  decision: DrawdownAlertDecision,
  sameDayReread: boolean,
): DrawdownAlert {
  if (drawdown.status !== 'COMPUTED') return { status: 'INACTIVE' };
  if (decision.kind === 'ALERT') {
    return {
      status: 'ACTIVE',
      drawdown: drawdown.drawdown,
      tier: decision.tier,
      ...(decision.previousTier === undefined ? {} : { previousTier: decision.previousTier }),
      sameDayReread,
      reason:
        `${DRAWDOWN_ALERT_MARKER} : drawdown a ${pct(drawdown.drawdown)} depuis le plus haut, au seuil de ` +
        `${pct(DRAWDOWN_ALERT_THRESHOLD)} ou au-dela (§6). Les reequilibrages continuent normalement : ` +
        `un plongeon est le moment de continuer a acheter. Aucune vente : la decision de sortir ` +
        `reste humaine.`,
    };
  }
  if (decision.kind === 'ALREADY_SIGNALED') {
    // Au dernier palier (-95 %), le suivant (-105 %) serait sous -100 % : il n'existe pas, on ne l'annonce pas.
    const prochain = decision.nextTier.lt(DRAWDOWN_FLOOR)
      ? ''
      : `, prochain palier a ${palierPct(decision.nextTier)}`;
    return {
      status: 'SIGNALED',
      drawdown: drawdown.drawdown,
      tier: decision.tier,
      nextTier: decision.nextTier,
      mention:
        `Recul ${pct(drawdown.drawdown)} depuis le plus haut, sous le seuil d'alerte de ` +
        `${palierPct(DRAWDOWN_ALERT_THRESHOLD)} : deja signale${prochain}.`,
    };
  }
  return { status: 'INACTIVE' };
}

// --- L'etape 7 ---------------------------------------------------------------

export type SnapshotWrite =
  | { readonly status: 'TO_RECORD'; readonly record: SnapshotToRecord }
  | {
      readonly status: 'SKIPPED';
      readonly code: 'ALREADY_SNAPSHOTTED' | 'NO_CARRIED_INDEX';
      readonly reason: string;
    };

export interface SnapshotStepInput {
  readonly runDate: IsoDate;
  /** Horodatage injecte : `snapshots.created_at`, et borne haute des flux. */
  readonly runInstant: Date;
  readonly holdings: Holdings;
  readonly weights: Weights;
  readonly totalValue: UsdcAmount;
  /** La fenetre OHLCV du §8, rendue telle quelle par le run. */
  readonly history: Readonly<Record<PricedAsset, readonly DailyCandle[]>>;
  /** La tete de la serie de photos, ou rien au premier run. */
  readonly previous: SnapshotRecord | undefined;
  /** Flux depuis `previous.createdAt` ; vide quand il n'y a pas de photo. */
  readonly flows: readonly FlowInstant[];
}

export interface SnapshotStep {
  readonly drawdown: DrawdownState;
  readonly drawdownAlert: DrawdownAlert;
  readonly benchmarks: Readonly<Record<string, Decimal>>;
  readonly gaps: readonly BenchmarkGap[];
  readonly write: SnapshotWrite;
}

/**
 * L'etape 7 en entier : benchmarks, drawdown, alerte, et la photo a ecrire.
 *
 * Tout est **calcule** avant l'etape 5, alors que la spec place l'etape 7 apres,
 * parce que l'alerte de drawdown est une entree du rapport et des alertes, et
 * que le run doit la connaitre meme s'il s'abandonne a l'etape 5. Seule l'**ecriture** reste a l'etape 7 : un run abandonne rend
 * avant d'y arriver et ne laisse donc aucune photo.
 */
export function prepareSnapshot(input: SnapshotStepInput): SnapshotStep {
  const { previous, runDate } = input;

  const drawdown: DrawdownState =
    previous === undefined
      ? {
          status: 'UNAVAILABLE',
          code: 'NO_PREVIOUS_SNAPSHOT',
          reason: `aucune photo anterieure au ${runDate} : il n'y a pas de sommet dont reculer, et ce n'est pas un drawdown nul.`,
        }
      : previous.runDate < runDate
        ? chain({ ...input, previous })
        : storedState(previous, runDate);

  /*
   * Le premier run n'a pas de drawdown mais a un indice : il ouvre la chaine a 1.
   * Les autres indisponibilites n'en ont pas — elles disent precisement qu'aucun
   * indice ne se calcule —, et c'est ce qui interdit d'ecrire la photo.
   */
  const carried =
    drawdown.status === 'COMPUTED'
      ? drawdown.carried
      : drawdown.code === 'NO_PREVIOUS_SNAPSHOT' && previous === undefined
        ? INCEPTION
        : undefined;

  const values: Record<string, Decimal> = {};
  const gaps: BenchmarkGap[] = [];
  const jours = marketDays(input.history);
  if ('gap' in jours) gaps.push(jours.gap);
  else {
    holdMetrics(HOLD_BTC_KEYS, HOLD_BTC, jours.days, values, gaps);
    holdMetrics(HOLD_5050_KEYS, HOLD_50_50, jours.days, values, gaps);
  }

  if (carried !== undefined) {
    values[PORTFOLIO_KEYS.index] = carried.index;
    values[PORTFOLIO_KEYS.peak] = carried.peak;
  }
  if (drawdown.status === 'COMPUTED') {
    values[PORTFOLIO_KEYS.drawdown] = drawdown.drawdown;
  } else {
    gaps.push({
      key: PORTFOLIO_KEYS.drawdown,
      code: drawdown.code,
      reason: drawdown.reason,
    });
  }

  /*
   * L'etat des paliers (epic #122). La regle est celle du noyau ; un recul
   * indisponible lui est donne tel quel, et elle conserve le palier (D5).
   * Chaque cle n'existe que si elle vaut quelque chose : une cle absente
   * veut dire « rien signale », et n'est donc **pas** une lacune de benchmark.
   * Elles ne partent en base qu'avec la photo, que `writeOf` decide.
   */
  const prior = priorTierOf(previous, runDate);
  const decision = decideDrawdownAlert(prior, drawdown.status === 'COMPUTED' ? drawdown.drawdown : undefined);
  if (decision.signaledAfter !== undefined) values[PORTFOLIO_KEYS.signaledTier] = decision.signaledAfter;
  if (prior !== undefined) values[PORTFOLIO_KEYS.priorTier] = prior;

  return {
    drawdown,
    drawdownAlert: drawdownAlertOf(drawdown, decision, previous?.runDate === runDate),
    benchmarks: values,
    gaps,
    write: writeOf(input, values, carried),
  };
}

function writeOf(
  input: SnapshotStepInput,
  benchmarks: Readonly<Record<string, Decimal>>,
  carried: CarriedIndex | undefined,
): SnapshotWrite {
  const { previous, runDate } = input;
  if (previous !== undefined && previous.runDate === runDate) {
    return {
      status: 'SKIPPED',
      code: 'ALREADY_SNAPSHOTTED',
      reason: `photo du ${runDate} deja prise : la reecrire rechainerait l'indice sur lui-meme et compterait deux fois le rendement du jour.`,
    };
  }
  if (carried === undefined) {
    return {
      status: 'SKIPPED',
      code: 'NO_CARRIED_INDEX',
      reason: `aucun indice de croissance a porter pour le ${runDate} : la photo n'est pas ecrite plutot que de rompre la chaine.`,
    };
  }
  return {
    status: 'TO_RECORD',
    record: {
      runDate,
      totalValueUsdc: input.totalValue,
      weights: input.weights,
      positions: input.holdings,
      benchmarks,
      createdAt: input.runInstant,
    },
  };
}
