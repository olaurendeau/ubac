import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';

import type { Holdings } from '../../src/core/portfolio.js';
import type { RebalanceParams } from '../../src/core/strategy/rebalance.js';
import {
  DEFAULT_REBALANCE_PARAMS,
  cashBand,
  decide,
} from '../../src/core/strategy/rebalance.js';
import type { Intent, Price, Quantity, RejectionCode, UsdcAmount, Verdict, Weight, Weights } from '../../src/core/types.js';
import { ORDRES_EN_VOL_MARKER } from '../../src/jobs/daily.js';
import { HOLD_5050_KEYS, HOLD_BTC_KEYS, PORTFOLIO_KEYS } from '../../src/jobs/snapshot.js';
import type {
  CompletedRun,
  DailyReportInput,
  ReportCashFlow,
  ReportExecutedOrder,
  ReportMovements,
  ReportExecution,
  ReportOutcome,
  TwrPoint,
} from '../../src/report/daily-report.js';
import {
  DERNIERS_MOUVEMENTS,
  MAX_COLONNES,
  ORDRES_EN_VOL_MARKER as REPORT_ORDRES_EN_VOL_MARKER,
  REPORT_TAG,
  bandDistance,
  journal,
  renderDailyReport,
  twrGraph,
  HOLD_5050_KEYS as REPORT_5050_KEYS,
  HOLD_BTC_KEYS as REPORT_BTC_KEYS,
  PORTFOLIO_KEYS as REPORT_PORTFOLIO_KEYS,
} from '../../src/report/daily-report.js';
import { defauts, lignes, parcourir, ratio, sansMotsAjoutes } from './rendu-html.js';

/**
 * Le rendu du §9, sur un etat fige. **Aucun reseau, aucune cle, aucune base** :
 * ce fichier n'importe que du code pur, et `src/jobs/snapshot.ts` n'y sert qu'a
 * confronter deux tables de cles.
 *
 * Ce qu'il etablit : le rapport entier ligne a ligne sur un etat fige ; la
 * distance au prochain declenchement aux deux bornes, **dessus** et de part et
 * d'autre, et son accord avec `decide()` ; le P&L lu sur l'indice de croissance
 * et jamais sur la valeur ; un rapport qui part sur quatre triggers `NONE` ; une
 * metrique absente dite absente avec son motif ; et les cles lues ici egales a
 * celles que la photo ecrit.
 */

// --- L'etat fige ------------------------------------------------------------

const dec = (value: string): Decimal => new Decimal(value);
const poids = (value: string): Weight => dec(value) as Weight;

const WEIGHTS: Weights = { BTC: poids('0.41'), ETH: poids('0.28'), USDC: poids('0.31') };

const HOLDINGS: Holdings = {
  BTC: dec('0.5') as Quantity,
  ETH: dec('8') as Quantity,
  USDC: dec('31000') as Quantity,
};

const PRICES = { BTC: dec('82000') as Price, ETH: dec('3500') as Price };

/** Quatre lignes `NONE` : le cas nominal du §9, celui qui doit partir quand meme. */
const intent = (strategy: ReportOutcome['strategy'], reason: string): Intent => ({
  runDate: '2026-09-13',
  strategy,
  trigger: 'NONE',
  reason,
  weightsBefore: WEIGHTS,
  weightsTarget: DEFAULT_REBALANCE_PARAMS.targets,
  legs: [],
});

const ACCEPTE: Verdict = { status: 'ACCEPTED', orders: [], ignored: [] };

const OUTCOMES: readonly ReportOutcome[] = [
  { strategy: 'rebalance', isShadow: false, intent: intent('rebalance', 'poids USDC dans la bande : aucun reequilibrage'), verdict: ACCEPTE },
  { strategy: 'rebalance_ab', isShadow: true, intent: intent('rebalance_ab', 'ratio dans la bande : aucun reequilibrage'), verdict: ACCEPTE },
  { strategy: 'ladder', isShadow: true, intent: intent('ladder', 'ancres posees au cours du jour'), verdict: ACCEPTE },
  { strategy: 'dca', isShadow: true, intent: intent('dca', 'hors jour de DCA'), verdict: ACCEPTE },
];

/**
 * Ce que la photo du jour porte. Aucune valeur n'est ronde : un rendu qui en
 * remplacerait une par une constante ne rendrait pas ces chiffres-la, et
 * `0.9999` est la sonde d'arrondi du Sharpe.
 */
const BENCHMARKS: Readonly<Record<string, Decimal>> = {
  [PORTFOLIO_KEYS.index]: dec('1.25'),
  [PORTFOLIO_KEYS.peak]: dec('1.30'),
  [PORTFOLIO_KEYS.drawdown]: dec('-0.0385'),
  [HOLD_BTC_KEYS.twr]: dec('0.4123'),
  [HOLD_BTC_KEYS.maxDrawdown]: dec('-0.2718'),
  [HOLD_BTC_KEYS.sharpe]: dec('1.4142'),
  [HOLD_5050_KEYS.twr]: dec('0.3010'),
  [HOLD_5050_KEYS.maxDrawdown]: dec('-0.3141'),
  [HOLD_5050_KEYS.sharpe]: dec('0.9999'),
};

const RUN: CompletedRun = {
  runDate: '2026-09-13',
  pricedOn: '2026-09-12',
  totalValue: dec('100000') as UsdcAmount,
  weights: WEIGHTS,
  holdings: HOLDINGS,
  history: {
    BTC: [{ date: '2026-09-10' }, { date: '2026-09-11' }, { date: '2026-09-12' }],
    ETH: [{ date: '2026-09-10' }, { date: '2026-09-11' }, { date: '2026-09-12' }],
  },
  benchmarks: BENCHMARKS,
  benchmarkGaps: [],
  drawdown: { status: 'COMPUTED', drawdown: dec('-0.0385') },
  drawdownAlert: { status: 'INACTIVE' },
  resync: { status: 'NOT_NEEDED' },
  liveRecompute: { status: 'NOT_NEEDED' },
  outcomes: OUTCOMES,
  executions: [],
};

/** La photo de la veille : c'est elle qui rend le P&L du jour calculable. */
const VEILLE = { runDate: '2026-09-12', benchmarks: { [PORTFOLIO_KEYS.index]: dec('1.20') } };

/**
 * Les photos lues a l'etape 4bis : quatre, **arretees a la veille**. Le point du
 * jour n'y est pas — il est compose par le rendu a partir du run —, et c'est
 * cette composition qui rend un second run identique au premier.
 */
const SERIE: readonly TwrPoint[] = [
  { runDate: '2026-09-09', benchmarks: { [PORTFOLIO_KEYS.index]: dec('1.10') } },
  { runDate: '2026-09-10', benchmarks: { [PORTFOLIO_KEYS.index]: dec('1.15') } },
  { runDate: '2026-09-11', benchmarks: { [PORTFOLIO_KEYS.index]: dec('1.18') } },
  { runDate: '2026-09-12', benchmarks: { [PORTFOLIO_KEYS.index]: dec('1.20') } },
];

/** Un flux tel que le run le lit, signe compris. `note` absente : personne n'a dit d'ou il venait. */
const flux = (instant: string, montant: string, note: string | null = null, id = `flux-${instant}`): ReportCashFlow => ({
  id,
  occurredAt: new Date(instant),
  occurredOn: instant.slice(0, 10),
  amount: dec(montant) as UsdcAmount,
  note,
});

/** Un ordre execute tel que le run le lit : `instant` est deja celui de D4, denouement ou creation. */
const ordre = (
  instant: string,
  side: 'BUY' | 'SELL',
  asset: string,
  quantite: string,
  prix: string,
  frais: string | null,
  options: { readonly open?: boolean; readonly id?: string } = {},
): ReportExecutedOrder => ({
  clientOrderId: options.id ?? `ubac-${instant}`,
  side,
  asset,
  filledQty: dec(quantite) as Quantity,
  filledPrice: dec(prix) as Price,
  fees: frais === null ? null : (dec(frais) as UsdcAmount),
  occurredAt: new Date(instant),
  occurredOn: instant.slice(0, 10),
  open: options.open ?? false,
});

const lus = (cashFlows: readonly ReportCashFlow[], orders: readonly ReportExecutedOrder[] = []): ReportMovements => ({
  status: 'READ',
  cashFlows,
  orders,
});

/** Le mouvement de la table reelle : un seul apport, anterieur au run. */
const MOUVEMENTS: ReportMovements = lus([flux('2026-09-01T10:00:00Z', '1000', 'virement initial')]);
const SANS_MOUVEMENT: ReportMovements = lus([]);

const INPUT: DailyReportInput = {
  run: RUN,
  params: DEFAULT_REBALANCE_PARAMS,
  previous: VEILLE,
  series: SERIE,
  movements: MOUVEMENTS,
};

/** Un point de serie, reduit a ce que le graphe lit. `indice` absent : la colonne restera vide. */
const point = (runDate: string, indice?: string): TwrPoint => ({
  runDate,
  benchmarks: indice === undefined ? {} : { [PORTFOLIO_KEYS.index]: dec(indice) },
});

/** Une serie de `n` photos, d'indice croissant et de dates distinctes, toutes anterieures au run. */
function serieDe(n: number): readonly TwrPoint[] {
  return Array.from({ length: n }, (_, rang) => {
    const jour = new Date(Date.UTC(2000, 0, 1) + rang * 86_400_000).toISOString().slice(0, 10);
    return point(jour, dec('1').plus(dec(String(rang)).div(10_000)).toFixed(6));
  });
}

const avecRun = (patch: Partial<CompletedRun>): DailyReportInput => ({
  ...INPUT,
  run: { ...RUN, ...patch },
});

/** Les six etats d'un ordre du jour (E28), au niveau du fichier : la matrice du S6 les rejoue un a un. */
const ordrePlace = (clientOrderId: string, side: 'BUY' | 'SELL'): ReportExecution['rejets'][number]['order'] => ({
  clientOrderId,
  asset: 'BTC',
  quote: 'USDC',
  side,
  quantity: dec('0.14') as Quantity,
  limitPrice: dec('50050') as Price,
});
const EXECUTION: ReportExecution = {
  strategy: 'rebalance',
  ordres: [
    { order: ordrePlace('a', 'SELL'), etat: 'EXECUTE', filled: dec('0.14'), fees: dec('4.2042') },
    { order: ordrePlace('b', 'SELL'), etat: 'PARTIEL', filled: dec('0.05'), fees: dec('1.5') },
    { order: ordrePlace('c', 'BUY'), etat: 'NON_EXECUTE', filled: dec('0'), fees: dec('0') },
    { order: ordrePlace('d', 'BUY'), etat: 'NON_LU', filled: dec('0'), fees: null },
  ],
  rejets: [
    { order: ordrePlace('e', 'BUY'), reason: 'INVALID_LIMIT_PRICE_POST_ONLY', postOnly: true },
    { order: ordrePlace('f', 'SELL'), reason: 'INSUFFICIENT_FUND', postOnly: false },
  ],
};

// --- Le rapport entier, sur l'etat fige -------------------------------------

describe('rendu — la sortie attendue, ligne a ligne', () => {
  it('rend exactement le rapport de l’etat fige', () => {
    expect(lignes(renderDailyReport(INPUT).html)).toEqual([
      'Ubac — rapport du 2026-09-13',
      "Prix de cloture du 2026-09-12. Les ordres de la production partent en limit post-only ; les ombres n'en placent aucun.",
      'Valeur totale | P&L jour (TWR) | P&L cumule (TWR)',
      '100000.00 USDC | +4.17 % | +25.00 %',
      'Distance au prochain declenchement',
      'Bande | Constate | Bornes | Distance',
      'Bande de cash (A) | USDC 31.00 % | [27.00 %, 33.00 %] | 2.00 pt de la borne haute',
      "Declencheur B desarme : le ratio BTC/ETH n'est pas surveille en production (§5.2).",
      'Evolution du portefeuille (TWR cumule)',
      "P&L cumule (TWR) depuis la premiere photo, lu sur l'indice de croissance : 5 photo(s), du 2026-09-09 au 2026-09-13, 1 colonne = 1 photo. Echelle de +10.00 % a +25.00 %, et non depuis zero : une variation faible occupe toute la hauteur.",
      'Decision du jour',
      'Strategie | Trigger | Jambes | Risque | Motif',
      'rebalance | NONE | 0 jambe(s) | ACCEPTED | poids USDC dans la bande : aucun reequilibrage',
      'rebalance_ab (ombre) | NONE | 0 jambe(s) | ACCEPTED | ratio dans la bande : aucun reequilibrage',
      'ladder (ombre) | NONE | 0 jambe(s) | ACCEPTED | ancres posees au cours du jour',
      'dca (ombre) | NONE | 0 jambe(s) | ACCEPTED | hors jour de DCA',
      'Ordres du jour',
      'Ordres | Nombre',
      'Place | 0',
      'Execute | 0',
      'Partiel | 0',
      'Non execute | 0',
      'Statut non lu | 0',
      'Rejete (post-only) | 0',
      'Rejete (autre motif) | 0',
      'Frais reels | 0.00 USDC',
      "Aucun ordre n'est parti aujourd'hui.",
      'Allocation',
      'Ligne | Quantite | Poids | Cible | Ecart',
      'BTC | 0.50000000 | 41.00 % | 40.00 % | +1.00 %',
      'ETH | 8.00000000 | 28.00 % | 30.00 % | -2.00 %',
      'USDC | 31000.00000000 | 31.00 % | 30.00 % | +1.00 %',
      'Comparaison',
      '| TWR cumule | Max drawdown | Sharpe 90 j',
      'Portefeuille | +25.00 % | indisponible | indisponible',
      'Hold BTC | +41.23 % | -27.18 % | 1.41',
      'Hold 50/50 | +30.10 % | -31.41 % | 1.00',
      "Ladder (ombre) | sans courbe en phase 1 : aucune strategie n'execute, son portefeuille simule serait le portefeuille reel",
      "DCA (ombre) | sans courbe en phase 1 : aucune strategie n'execute, son portefeuille simule serait le portefeuille reel",
      "Portefeuille : TWR depuis la premiere photo. Hold : fenetre OHLCV de 3 jour(s), du 2026-09-10 au 2026-09-12. Les deux periodes ne coincident pas tant que le systeme n'a pas tourne aussi longtemps que la fenetre.",
      "Recul actuel depuis le plus haut : -3.85 %. Ce n'est pas un max drawdown : la photo porte l'indice et son sommet, pas la serie — ni le pire recul passe ni le Sharpe du portefeuille ne s'en lisent.",
      'Ladder et DCA : leur decision du jour figure ci-dessus ; leur P&L demande un rejeu jour par jour, pas une photo.',
      'Derniers mouvements',
      'Date | Mouvement | Montant | Detail',
      '2026-09-01 | Apport | 1000.00 USDC | virement initial',
      'Les 8 plus recents au plus, apports, retraits et ordres executes confondus, du plus recent au plus ancien, quelle que soit leur date. Montant vu du cash : un retrait ou un achat est negatif, un apport ou une vente positif. Un ordre compte pour sa quantite executee au prix moyen, hors frais ; en cours, il est encore au carnet et date de sa creation.',
      'Lexique',
      'Terme | Definition',
      "P&L | Profit and loss : ce que le portefeuille a gagne ou perdu sur la periode, en pourcentage de ce qu'il valait.",
      "TWR | Time-weighted return : le rendement une fois les apports et les retraits neutralises, donc ce que la gestion a fait et non ce qu'un virement a ajoute.",
      "indice de croissance | Le cumul des rendements quotidiens, flux exclus, parti de 1,00 a la premiere photo : a 1,25 le portefeuille a gagne 25 % depuis l'origine.",
      "photo | L'etat du portefeuille enregistre une fois par jour — valeur, poids, quantites et metriques — et jamais recalcule ensuite.",
      "prix de cloture | Le dernier cours du dernier jour clos, le seul qui ne bouge plus ; celui du jour en cours change encore, et une decision prise dessus serait fausse sans qu'aucun seuil ne morde.",
      "USDC | Le dollar numerique qui sert de monnaie au portefeuille : tout y est valorise, et le cash n'est detenu que sous cette forme.",
      "bande | L'intervalle dans lequel une grandeur surveillee a le droit de flotter sans qu'aucun reequilibrage ne soit propose.",
      "borne | L'une des deux extremites d'une bande. Elle appartient a la bande : etre exactement dessus ne declenche rien, le pas suivant si.",
      "trigger | Ce qui a declenche la decision du jour, ou NONE quand rien ne l'a declenchee.",
      "jambe | Un ordre elementaire d'un reequilibrage : un actif, un sens et un montant. Une decision en compte zero, une, ou plusieurs.",
      'risque | Le verdict de la couche de risque sur la decision du jour : ACCEPTED si elle passe, REJECTED suivi du code du refus sinon.',
      "place | Un ordre que l'exchange a accepte et pose au carnet. Les quatre etats qui suivent se partagent les ordres places, et eux seuls.",
      'execute | Un ordre place entierement rempli : la quantite demandee a change de mains au prix limite ou mieux.',
      'partiel | Un ordre place dont une partie seulement a ete remplie ; la quantite remplie est donnee entre parentheses.',
      "non execute | Un ordre place dont rien n'a encore ete rempli, ou qui a pris fin sans l'etre.",
      "statut non lu | Un ordre place dont le run n'a pas pu relire l'etat : il n'est compte ni execute ni non execute, et ses frais restent inconnus.",
      "post-only | Un ordre qui ne doit jamais croiser le carnet : s'il le croisait, l'exchange le rejette, et c'est le fonctionnement normal, pas une panne.",
      "frais reels | Les frais que l'exchange a effectivement preleves sur les ordres du jour, tels qu'il les rend, et jamais une estimation.",
      'poids | La part que represente une ligne dans la valeur totale, en pourcentage. La colonne Cible donne la part visee, la colonne Ecart la difference des deux.',
      "ombre | Une strategie evaluee chaque jour mais qui ne place jamais d'ordre : elle sert de point de comparaison, pas de gestion.",
      "hold | Ne rien faire, et le mesurer : Hold BTC garde du BTC seul, Hold 50/50 garde moitie BTC moitie ETH, aucun des deux n'arbitre jamais.",
      "ladder | Une strategie en echelle : une ancre par actif, un achat quand le cours passe un palier sous elle, une vente quand il en passe un au-dessus. En phase 1 elle est en ombre.",
      'DCA | Dollar cost averaging : acheter un montant fixe a intervalle fixe, sans regarder le cours. En phase 1 elle est en ombre.',
      "max drawdown | La pire baisse jamais subie entre un sommet et le creux qui l'a suivi, sur toute la periode mesuree.",
      "recul actuel depuis le plus haut | De combien l'indice est descendu sous son plus haut connu, aujourd'hui et non dans le passe. C'est la mesure sur laquelle l'alerte de drawdown se declenche.",
      'Sharpe 90 j | Le rendement rapporte a son agitation sur les 90 derniers jours : plus il est haut, plus la performance a ete reguliere plutot que chanceuse.',
      'fenetre OHLCV | Le nombre de jours de cours — ouverture, haut, bas, cloture, volume — que le run a relus pour calculer les courbes de reference.',
      "mouvement | Une ligne des derniers mouvements : un apport ou un retrait d'USDC, ou un ordre execute en tout ou en partie. Le montant est vu du cash : un retrait ou un achat est negatif. Le TWR neutralise les apports et les retraits ; un ordre ne fait qu'echanger une ligne contre une autre.",
      "NONE | Aucune bande n'est franchie : le run constate l'etat du portefeuille et ne propose rien.",
    ]);
  });

  it('porte le tag du §9, un objet lisible et rien d’externe', () => {
    const mail = renderDailyReport(INPUT);
    expect(mail.tags).toEqual([REPORT_TAG]);
    expect(REPORT_TAG).toBe('daily-report');
    expect(mail.subject).toBe('✅ Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — aucun declenchement');
    /* HTML en ligne : ni feuille distante, ni image, ni script. */
    expect(mail.html).not.toMatch(/<(link|img|script|style)\b/);
    expect(mail.html).toContain('style="font-family');
  });

  it('echappe ce qu’il cite : un motif balise ne devient pas du balisage', () => {
    const balise = { ...OUTCOMES[0]!, intent: intent('rebalance', 'poids <b>0.31</b> & "cible"') };
    const html = renderDailyReport(avecRun({ outcomes: [balise] })).html;
    expect(html).toContain('poids &lt;b&gt;0.31&lt;/b&gt; &amp; &quot;cible&quot;');
    expect(html).not.toContain('<b>0.31</b>');
  });
});

// --- Le rapport part meme sans declenchement --------------------------------

describe('§9 — un rapport part meme quand le trigger vaut NONE', () => {
  it('rend un courrier complet sur quatre triggers NONE', () => {
    const mail = renderDailyReport(INPUT);
    expect(RUN.outcomes.every((outcome) => outcome.intent.trigger === 'NONE')).toBe(true);
    expect(mail.html).toContain('Decision du jour');
    expect(mail.subject).toContain('aucun declenchement');
    expect(mail.html.length).toBeGreaterThan(500);
  });

  it('annonce le declenchement et les jambes quand il y en a', () => {
    const tire: ReportOutcome = {
      ...OUTCOMES[0]!,
      intent: {
        ...intent('rebalance', 'poids USDC sous la borne basse : retour a la cible'),
        trigger: 'CASH_BAND',
        legs: [
          { asset: 'BTC', quote: 'USDC', side: 'SELL', amount: dec('4000') as UsdcAmount, limitPrice: PRICES.BTC },
        ],
      },
    };
    const mail = renderDailyReport(avecRun({ outcomes: [tire, ...OUTCOMES.slice(1)] }));
    expect(mail.subject).toBe('🔄 Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — CASH_BAND, 1 jambe(s)');
    expect(lignes(mail.html)).toContain(
      'rebalance | CASH_BAND | 1 jambe(s) | ACCEPTED | poids USDC sous la borne basse : retour a la cible',
    );
  });

  it('met l’alerte de drawdown du §6 devant la décision, et la rend en clair', () => {
    const mail = renderDailyReport(
      avecRun({ drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.2612'), tier: dec('-0.25'), reason: 'ALERTE_DRAWDOWN : recul a -26.12 %' } }),
    );
    expect(mail.subject).toBe(
      '🚨 Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — ALERTE DRAWDOWN (recul -26.12 %) — aucun declenchement',
    );
    expect(mail.html).toContain('ALERTE_DRAWDOWN : recul a -26.12 %');
  });

  /* L'alerte n'ecrase plus la decision : un jour de drawdown avec ordres, l'objet porte les deux (#115). */
  it('montre l’alerte de drawdown ET la décision avec ses jambes dans l’objet', () => {
    const tire: ReportOutcome = {
      ...OUTCOMES[0]!,
      intent: {
        ...intent('rebalance', 'poids USDC sous la borne basse : retour a la cible'),
        trigger: 'CASH_BAND',
        legs: [
          { asset: 'BTC', quote: 'USDC', side: 'BUY', amount: dec('4000') as UsdcAmount, limitPrice: PRICES.BTC },
          { asset: 'ETH', quote: 'USDC', side: 'BUY', amount: dec('2000') as UsdcAmount, limitPrice: PRICES.ETH },
        ],
      },
    };
    const mail = renderDailyReport(
      avecRun({
        outcomes: [tire, ...OUTCOMES.slice(1)],
        drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.2617'), tier: dec('-0.25'), reason: 'ALERTE_DRAWDOWN : drawdown a -26.17 %' },
      }),
    );
    expect(mail.subject).toBe(
      '🚨 Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — ALERTE DRAWDOWN (recul -26.17 %) — CASH_BAND, 2 jambe(s)',
    );
  });

  it('le dit plutot que d’inventer un trigger quand aucune ligne n’est en production', () => {
    const mail = renderDailyReport(avecRun({ outcomes: OUTCOMES.slice(1) }));
    expect(mail.subject).toContain('aucune strategie de production');
  });

  it('rejette le verdict de risque avec son code', () => {
    const rejete: ReportOutcome = {
      ...OUTCOMES[0]!,
      verdict: { status: 'REJECTED', rejections: [{ code: 'MIN_CASH', reason: 'cash projete trop bas' }] },
    };
    expect(lignes(renderDailyReport(avecRun({ outcomes: [rejete] })).html)).toContain(
      'rebalance | NONE | 0 jambe(s) | REJECTED:MIN_CASH | poids USDC dans la bande : aucun reequilibrage',
    );
  });
});

describe('CV15 — un jour d’apport, le rapport dit ce que l’alerte ne dit plus', () => {
  /*
   * Le texte est celui du run : marqueur, ecart, apport, et la phrase du refus
   * d'executer (E60) que `daily.ts` y ajoute. Le rendu ne la connait pas et ne
   * la reecrit pas ; ce litteral en tient lieu.
   */
  const MOTIF =
    "ETAT_RESYNCHRONISE : USDC : 32100 sur l'exchange contre 30000 en interne, explique par 2100 USDC de flux enregistres depuis la photo. Jour de resynchronisation : le run refuse d'executer (O6).";
  const EXPLIQUE = { status: 'RESYNCHRONIZED', explainedByFlows: true, reason: MOTIF } as const;
  /** L'encadre et lui seul : les decisions de `OUTCOMES` ne portent pas ce motif, mais celles d'un vrai run, si. */
  const encadre = (html: string): readonly string[] =>
    lignes(html).filter((ligne) => ligne.startsWith('Etat interne resynchronise, ecart explique par les flux enregistres.'));

  it('l’encadre porte le motif entier, refus d’executer compris, et l’objet le resume', () => {
    const mail = renderDailyReport(avecRun({ resync: EXPLIQUE }));

    expect(encadre(mail.html)).toEqual([
      `Etat interne resynchronise, ecart explique par les flux enregistres. Aucune alerte n'est partie pour cet ecart : c'est ce rapport qui le dit. Aucun ordre n'est place aujourd'hui.${MOTIF}`,
    ]);
    expect(mail.subject).toBe('✅ Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — etat resynchronise par un apport, aucun ordre');
  });

  /* Un ecart non explique part deja en `RECONCILIATION_DRIFT`, qui porte ce texte : le rapport ne le repete pas. */
  it('se tait sur un ecart non explique, et sur un jour sans resynchronisation', () => {
    const casDuJour = [
      [{ ...EXPLIQUE, explainedByFlows: false }, 'ETAT RESYNCHRONISE, ECART NON EXPLIQUE'],
      [{ status: 'NOT_NEEDED' }, 'aucun declenchement'],
    ] as const;
    for (const [resync, segment] of casDuJour) {
      const mail = renderDailyReport(avecRun({ resync }));
      expect(encadre(mail.html)).toEqual([]);
      /* L'objet, lui, dit l'ecart non explique : ligne 3 de la table (#117), le corps n'en dit rien. */
      expect(mail.subject.endsWith(` — ${segment}`)).toBe(true);
      expect(lignes(mail.html).some((ligne) => ligne.startsWith('etat interne resynchronise |'))).toBe(false);
    }
  });

  it('l’alerte de drawdown précède la décision dans l’objet, sans l’effacer', () => {
    const mail = renderDailyReport(
      avecRun({ resync: EXPLIQUE, drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.2612'), tier: dec('-0.25'), reason: 'ALERTE_DRAWDOWN' } }),
    );
    expect(mail.subject).toContain('ALERTE DRAWDOWN (recul -26.12 %) — etat resynchronise par un apport, aucun ordre');
    expect(encadre(mail.html)).toHaveLength(1);
  });

  it('glose le terme au lexique ce jour-la, et il est imprime dans le corps', () => {
    const rendu = lignes(renderDailyReport(avecRun({ resync: EXPLIQUE })).html);
    const glose = rendu.filter((ligne) => ligne.startsWith('etat interne resynchronise |'));
    expect(glose).toHaveLength(1);
    expect(rendu.some((ligne) => ligne.toLowerCase().startsWith('etat interne resynchronise, ecart'))).toBe(true);
  });
});

describe('D7 — le jour ou la decision de production est recalculee sur le mid, le rapport le dit en tete', () => {
  /* Le texte est celui du run : marqueur, les deux ecarts signes, ce que la cloture proposait. Le litteral en tient lieu. */
  const MOTIF =
    'RECALCUL_AU_MID : decision de production recalculee sur le mid en direct (BTC -4.6000 %, ETH -5.3000 % depuis la cloture) ; a la cloture elle proposait CASH_BAND, 2 jambe(s)';
  const RECALCULE = { status: 'RECOMPUTED', reason: MOTIF } as const;
  const AU_MID: readonly ReportOutcome[] = OUTCOMES.map((o) =>
    o.isShadow ? o : { ...o, intent: { ...o.intent, weightsBefore: { ...WEIGHTS, USDC: poids('0.3576') } } },
  );
  const encadre = (html: string): readonly string[] =>
    lignes(html).filter((ligne) => ligne.startsWith('Decision de production recalculee sur le mid en direct.'));

  it('l’encadre porte les deux ecarts, le poids USDC de la production au mid, et ce qui reste a la cloture', () => {
    const mail = renderDailyReport(avecRun({ liveRecompute: RECALCULE, outcomes: AU_MID }));

    expect(encadre(mail.html)).toEqual([
      `Decision de production recalculee sur le mid en direct. Poids USDC de la production au mid : 35.76 %. Les ombres, l'allocation et les distances au declencheur restent a la cloture.${MOTIF}`,
    ]);
    const [, tete = ''] = mail.html.split('<h1');
    expect(tete.indexOf('Decision de production recalculee')).toBeLessThan(tete.indexOf('Valeur totale'));
    expect(mail.subject).toBe(renderDailyReport(avecRun({ outcomes: AU_MID })).subject);
  });

  it('le texte du run est echappe', () => {
    const mail = renderDailyReport(avecRun({ liveRecompute: { status: 'RECOMPUTED', reason: 'RECALCUL <b>&</b>' } }));

    expect(mail.html).toContain('RECALCUL &lt;b&gt;&amp;&lt;/b&gt;');
    expect(mail.html).not.toContain('<b>&</b>');
  });

  it('se tait quand rien n’a ete recalcule, et quand le recalcul a ete refuse', () => {
    for (const liveRecompute of [{ status: 'NOT_NEEDED' }, { status: 'REFUSED', reason: MOTIF }] as const) {
      const mail = renderDailyReport(avecRun({ liveRecompute }));
      expect(mail.html).not.toContain('Decision de production recalculee');
    }
  });
});

// --- Le P&L est un TWR ------------------------------------------------------

describe('§9 et C27 — le P&L se lit sur l’indice de croissance, jamais sur la valeur', () => {
  it('lit le cumul comme indice - 1 et le jour comme quotient de deux indices', () => {
    /*
     * 1.25 / 1.20 - 1 = 4.1666… %. La valeur totale est la meme dans les deux
     * sondes, et le P&L change : c'est l'indice qui parle, pas la valeur.
     */
    expect(lignes(renderDailyReport(INPUT).html)).toContain('100000.00 USDC | +4.17 % | +25.00 %');

    const autreIndice: DailyReportInput = {
      ...INPUT,
      run: { ...RUN, benchmarks: { ...BENCHMARKS, [PORTFOLIO_KEYS.index]: dec('1.10') } },
    };
    expect(lignes(renderDailyReport(autreIndice).html)).toContain(
      '100000.00 USDC | -8.33 % | +10.00 %',
    );
  });

  it('declare le P&L du jour indisponible sans photo de reference, et ne se replie pas sur la valeur', () => {
    const sansVeille = renderDailyReport({ run: RUN, params: DEFAULT_REBALANCE_PARAMS, movements: SANS_MOUVEMENT });
    expect(lignes(sansVeille.html)).toContain('100000.00 USDC | indisponible | +25.00 %');
    expect(sansVeille.html).toContain('une variation de valeur brute n&#39;en serait pas un (C27)');
  });

  it('refuse la photo du jour meme comme reference : le quotient vaudrait 1', () => {
    const memeJour = renderDailyReport({ ...INPUT, previous: { runDate: '2026-09-13', benchmarks: BENCHMARKS } });
    expect(lignes(memeJour.html)).toContain('100000.00 USDC | indisponible | +25.00 %');
    expect(memeJour.html).toContain('se lirait comme une journee plate');
  });
});

// --- L'objet porte les deux TWR du corps ------------------------------------

/**
 * L'objet resume la case d'en-tete pour l'ecran verrouille : « jour X · cumul Y »
 * apres la valeur. Les sondes litterales tiennent le signe et l'ordre ; la
 * derniere confronte l'objet au corps sur une grille d'indices, de sorte qu'un
 * objet qui calculerait son propre P&L — ou arrondirait autrement — rougisse.
 */
describe('objet — les TWR du jour et cumule, ceux du corps et pas d’autres', () => {
  /** Le segment TWR de l'objet : entre la valeur et la mention finale. */
  const twrDe = (subject: string): string => subject.split(' — ')[2] ?? '';
  const avecIndices = (aujourdhui: string | undefined, veille: string | undefined): DailyReportInput => ({
    params: DEFAULT_REBALANCE_PARAMS,
    series: SERIE,
    movements: MOUVEMENTS,
    run: {
      ...RUN,
      benchmarks:
        aujourdhui === undefined
          ? Object.fromEntries(Object.entries(BENCHMARKS).filter(([cle]) => cle !== PORTFOLIO_KEYS.index))
          : { ...BENCHMARKS, [PORTFOLIO_KEYS.index]: dec(aujourdhui) },
    },
    ...(veille === undefined ? {} : { previous: { runDate: '2026-09-12', benchmarks: { [PORTFOLIO_KEYS.index]: dec(veille) } } }),
  });

  it.each([
    ['positifs', '1.25', '1.20', 'jour +4.17 % · cumul +25.00 %'],
    ['negatif le jour, positif en cumul', '1.10', '1.20', 'jour -8.33 % · cumul +10.00 %'],
    ['negatifs tous deux', '0.90', '0.95', 'jour -5.26 % · cumul -10.00 %'],
    ['nuls', '1', '1', 'jour +0.00 % · cumul +0.00 %'],
  ])('jour et cumul %s', (_cas, aujourdhui, veille, attendu) => {
    expect(renderDailyReport(avecIndices(aujourdhui, veille)).subject).toBe(
      `✅ Ubac 2026-09-13 — 100000.00 USDC — ${attendu} — aucun declenchement`,
    );
  });

  it('dit « jour n/d » sans photo de la veille, jamais la variation de valeur (C27)', () => {
    expect(renderDailyReport(avecIndices('1.25', undefined)).subject).toBe(
      '✅ Ubac 2026-09-13 — 100000.00 USDC — jour n/d · cumul +25.00 % — aucun declenchement',
    );
    /* Une photo du jour meme n'est pas une reference : le corps dit « indisponible », l'objet aussi. */
    const memeJour = renderDailyReport({ ...INPUT, previous: { runDate: '2026-09-13', benchmarks: BENCHMARKS } });
    expect(twrDe(memeJour.subject)).toBe('jour n/d · cumul +25.00 %');
  });

  it('dit « n/d » aux deux quand l’indice du jour manque ou n’est pas fini', () => {
    expect(twrDe(renderDailyReport(avecIndices(undefined, '1.20')).subject)).toBe('jour n/d · cumul n/d');
    expect(twrDe(renderDailyReport(avecIndices('NaN', '1.20')).subject)).toBe('jour n/d · cumul n/d');
  });

  it('garde le segment un jour d’alerte de drawdown, la mention ALERTE DRAWDOWN avant la décision', () => {
    const mail = renderDailyReport(
      avecRun({ drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.2612'), tier: dec('-0.25'), reason: 'ALERTE_DRAWDOWN' } }),
    );
    expect(mail.subject).toBe('🚨 Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — ALERTE DRAWDOWN (recul -26.12 %) — aucun declenchement');
  });

  it('garde le segment un jour de resynchronisation, la mention en fin', () => {
    const mail = renderDailyReport(
      avecRun({ resync: { status: 'RESYNCHRONIZED', explainedByFlows: true, reason: 'ETAT_RESYNCHRONISE' } }),
    );
    expect(mail.subject).toBe(
      '✅ Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — etat resynchronise par un apport, aucun ordre',
    );
  });

  it('rend exactement les chiffres de la case d’en-tete, absence comprise', () => {
    const indices = [undefined, '0.5', '0.95', '1', '1.0000499', '1.004999', '1.2', '1.25', '3.33333'];
    for (const aujourdhui of indices) {
      for (const veille of indices) {
        const mail = renderDailyReport(avecIndices(aujourdhui, veille));
        const caseEntete = lignes(mail.html).find((ligne) => ligne.startsWith('100000.00 USDC | '));
        const [, jour, cumul] = (caseEntete ?? '').split(' | ').map((cellule) => (cellule === 'indisponible' ? 'n/d' : cellule));
        expect(twrDe(mail.subject)).toBe(`jour ${jour ?? '?'} · cumul ${cumul ?? '?'}`);
      }
    }
  });
});

// --- Les metriques sont consommees, jamais recalculees ----------------------

describe('§9 — les metriques viennent de la photo, avec leur motif quand elles manquent', () => {
  it('dit « indisponible » et rend le motif plutot qu’un zero', () => {
    const troue = avecRun({
      benchmarks: { [PORTFOLIO_KEYS.index]: dec('1.25') },
      benchmarkGaps: [
        { key: 'hold_btc_*', code: 'EMPTY_SERIES', reason: 'aucun jour de marche fourni' },
        { key: HOLD_5050_KEYS.sharpe, code: 'WINDOW_INCOMPLETE', reason: 'fenetre de 90 rendements non pleine' },
      ],
      drawdown: { status: 'UNAVAILABLE', code: 'NO_PREVIOUS_SNAPSHOT', reason: 'aucune photo anterieure' },
    });
    const rendu = lignes(renderDailyReport(troue).html);
    expect(rendu).toContain('Hold BTC | indisponible | indisponible | indisponible');
    expect(rendu).toContain('Hold 50/50 | indisponible | indisponible | indisponible');
    /* Le motif groupe sous `hold_btc_*` remonte sur les trois metriques du hold. */
    expect(rendu).toContain('hold_btc_* | EMPTY_SERIES | aucun jour de marche fourni');
    expect(rendu).toContain('hold_5050_sharpe_90d | WINDOW_INCOMPLETE | fenetre de 90 rendements non pleine');
    expect(rendu.join('\n')).toContain('Recul actuel depuis le plus haut : indisponible');
    expect(rendu.join('\n')).not.toMatch(/Hold BTC \| [+-]?0\.00 %/);
  });

  it('traite une valeur non finie comme une absence, pas comme un nombre', () => {
    const nan = avecRun({ benchmarks: { ...BENCHMARKS, [HOLD_BTC_KEYS.twr]: dec('NaN') } });
    const rendu = lignes(renderDailyReport(nan).html);
    expect(rendu).toContain('Hold BTC | indisponible | -27.18 % | 1.41');
    expect(renderDailyReport(nan).html).not.toContain('NaN %');
  });

  it('lit les cles que la photo ecrit — les deux tables sont les memes', () => {
    expect(REPORT_BTC_KEYS).toEqual(HOLD_BTC_KEYS);
    expect(REPORT_5050_KEYS).toEqual(HOLD_5050_KEYS);
    expect(REPORT_PORTFOLIO_KEYS).toEqual(PORTFOLIO_KEYS);
    /* Non vide : sans cette sonde, deux tables vides « s'accorderaient » aussi. */
    expect(Object.values(REPORT_BTC_KEYS)).toContain('hold_btc_twr');
  });
});

// --- Les quatre comparaisons du §9, dont deux sans courbe -------------------

/**
 * Le §9 demande quatre comparaisons — hold BTC, hold 50/50, ladder et DCA. Deux
 * n'ont pas de courbe en phase 1 : `snapshot.ts` ne les ecrit pas, aucune
 * strategie ne placant d'ordre, et trois portefeuilles simules identiques au
 * reel feraient lire une comparaison la ou il n'y en a aucune. L'ecart est
 * assume, et porte par `docs/rapport-quotidien.md` §6 ; ces deux sondes le
 * tiennent : la raison est **dans le tableau**, et rien n'y fabrique de chiffre.
 */
describe('§9 — ladder et DCA : l’absence de courbe se dit la ou on la cherche', () => {
  const ombreLignes = (rendu: readonly string[]): readonly string[] =>
    rendu.filter((ligne) => /^(Ladder|DCA) \(ombre\) \|/.test(ligne));

  it('porte la raison dans le tableau, entre les hold et les notes', () => {
    const mail = renderDailyReport(INPUT);
    const rendu = lignes(mail.html);
    const titre = rendu.indexOf('Comparaison');
    const ladder = rendu.findIndex((ligne) => ligne.startsWith('Ladder (ombre) |'));
    const dca = rendu.findIndex((ligne) => ligne.startsWith('DCA (ombre) |'));
    const note = rendu.findIndex((ligne) => ligne.startsWith('Portefeuille : TWR depuis'));

    /* Dans le tableau, pas apres : un operateur qui cherche ces deux lignes tombe sur la raison. */
    expect(titre).toBeGreaterThan(-1);
    expect(ladder).toBeGreaterThan(titre);
    expect(dca).toBeGreaterThan(ladder);
    expect(note).toBeGreaterThan(dca);

    for (const ligne of ombreLignes(rendu)) {
      expect(ligne).toContain("aucune strategie n'execute");
      expect(ligne).toContain('serait le portefeuille reel');
    }
    /* La raison couvre les trois colonnes de metriques : sans cela, deux cellules vides se liraient comme un rendu casse. */
    expect(mail.html).toContain('colspan="3"');
  });

  it('ne fabrique aucune courbe : la photo n’en porte pas la cle, et en poser une ne change rien', () => {
    /* L'etat fige est bien celui que la photo ecrit : aucune cle d'ombre. */
    expect(Object.keys(BENCHMARKS).filter((cle) => /ladder|dca/.test(cle))).toEqual([]);

    const attendu = renderDailyReport(INPUT).html;
    const ombres = ombreLignes(lignes(attendu));
    expect(ombres).toHaveLength(2);
    for (const ligne of ombres) {
      /* Ni chiffre, ni pourcentage : une valeur sur ces lignes serait inventee. */
      expect(ligne).not.toMatch(/[+-]?\d+[.,]\d+/);
      expect(ligne).not.toContain('%');
      /* Ni « indisponible » : ce n'est pas un trou de la photo, c'est une absence assumee. */
      expect(ligne).not.toContain('indisponible');
    }

    /*
     * Le rendu ne lit aucune cle d'ombre : en planter dans la photo ne fait
     * apparaitre aucune courbe. Le jour ou le rejeu les produira, il faudra
     * toucher ce fichier — et cette sonde est ce qui le dira.
     */
    const plante = avecRun({
      benchmarks: {
        ...BENCHMARKS,
        ladder_twr: dec('0.99'),
        ladder_max_drawdown: dec('-0.5'),
        dca_twr: dec('0.42'),
      },
    });
    expect(renderDailyReport(plante).html).toBe(attendu);
  });
});

// --- La distance au prochain declenchement ----------------------------------

/** La seule valeur que le noyau ne produit pas. Bande par defaut : `[0.27, 0.33]` autour d'une cible USDC a 0.30. */
describe('§9 — la distance au prochain declenchement, aux deux bornes', () => {
  const BANDE = cashBand(DEFAULT_REBALANCE_PARAMS);
  const distance = (cash: string) => bandDistance(dec(cash), BANDE.lower, BANDE.upper);

  it('la bande par defaut est bien [0.27, 0.33]', () => {
    expect(BANDE.lower.toFixed(2)).toBe('0.27');
    expect(BANDE.upper.toFixed(2)).toBe('0.33');
  });

  it('dans la bande : les deux marges, et la plus courte designee', () => {
    const bas = distance('0.28');
    expect(bas.status === 'INSIDE' && bas.toLower.toFixed(4)).toBe('0.0100');
    expect(bas.status === 'INSIDE' && bas.toUpper.toFixed(4)).toBe('0.0500');
    expect(bas.status === 'INSIDE' && bas.side).toBe('LOWER');
    expect(bas.status === 'INSIDE' && bas.onEdge).toBe(false);

    const haut = distance('0.325');
    expect(haut.status === 'INSIDE' && haut.gap.toFixed(4)).toBe('0.0050');
    expect(haut.status === 'INSIDE' && haut.side).toBe('UPPER');
  });

  it('exactement sur la borne basse : distance nulle, mais pas encore franchie', () => {
    const sur = distance('0.27');
    expect(sur.status).toBe('INSIDE');
    expect(sur.status === 'INSIDE' && sur.onEdge).toBe(true);
    expect(sur.status === 'INSIDE' && sur.gap.isZero()).toBe(true);
    expect(sur.status === 'INSIDE' && sur.side).toBe('LOWER');
  });

  it('exactement sur la borne haute : distance nulle, mais pas encore franchie', () => {
    const sur = distance('0.33');
    expect(sur.status).toBe('INSIDE');
    expect(sur.status === 'INSIDE' && sur.onEdge).toBe(true);
    expect(sur.status === 'INSIDE' && sur.side).toBe('UPPER');
  });

  it('le dernier pas avant chaque borne reste dedans, le premier apres est dehors', () => {
    expect(distance('0.2700000001').status).toBe('INSIDE');
    expect(distance('0.2699999999').status).toBe('CROSSED');
    expect(distance('0.3299999999').status).toBe('INSIDE');
    expect(distance('0.3300000001').status).toBe('CROSSED');
  });

  it('deja hors bande : aucune distance, le depassement a la place', () => {
    const dessous = distance('0.20');
    expect(dessous.status === 'CROSSED' && dessous.side).toBe('LOWER');
    expect(dessous.status === 'CROSSED' && dessous.overshoot.toFixed(4)).toBe('0.0700');

    const dessus = distance('0.42');
    expect(dessus.status === 'CROSSED' && dessus.side).toBe('UPPER');
    expect(dessus.status === 'CROSSED' && dessus.overshoot.toFixed(4)).toBe('0.0900');
  });

  it('a egalite parfaite, designe la borne basse, et toujours la meme', () => {
    const centre = distance('0.30');
    expect(centre.status === 'INSIDE' && centre.toLower.eq(centre.toUpper)).toBe(true);
    expect(centre.status === 'INSIDE' && centre.side).toBe('LOWER');
  });

  it('une valeur ou une bande non finie ne ressort pas « dans la bande »', () => {
    expect(distance('NaN').status).toBe('UNDEFINED');
    expect(bandDistance(dec('0.30'), dec('NaN'), BANDE.upper).status).toBe('UNDEFINED');
    expect(bandDistance(dec('0.30'), dec('0.36'), dec('0.24')).status).toBe('UNDEFINED');
  });

  /**
   * L'accord avec la strategie : sur le meme etat, ce que le rapport annonce et
   * ce que `decide()` fait ne peuvent pas diverger. C'est ce qui rend une
   * inversion de comparaison visible — `lte` a la place de `lt`.
   */
  it.each([
    ['0.27', 'INSIDE', 'NONE'],
    ['0.2699', 'CROSSED', 'CASH_BAND'],
    ['0.33', 'INSIDE', 'NONE'],
    ['0.3301', 'CROSSED', 'CASH_BAND'],
    ['0.31', 'INSIDE', 'NONE'],
  ] as const)('cash %s : le rapport dit %s, decide() dit %s', (cash, attendu, trigger) => {
    const total = dec('100000');
    const usdc = total.mul(dec(cash));
    const risque = total.minus(usdc);
    const holdings: Holdings = {
      BTC: risque.div(2).div(PRICES.BTC) as Quantity,
      ETH: risque.div(2).div(PRICES.ETH) as Quantity,
      USDC: usdc as Quantity,
    };
    const decision = decide(
      { holdings, prices: PRICES, lastRatioRebalanceOn: null },
      { today: () => '2026-09-13' },
      DEFAULT_REBALANCE_PARAMS,
    );
    expect(decision.status === 'DECIDED' && decision.intent.trigger).toBe(trigger);
    expect(distance(cash).status).toBe(attendu);
  });

  it('rend la bande de ratio quand le declencheur B est arme, et seulement alors', () => {
    const armed: RebalanceParams = { ...DEFAULT_REBALANCE_PARAMS, ratioBandEnabled: true };
    const rendu = lignes(renderDailyReport({ ...INPUT, params: armed }).html);
    /* 0.41 / 0.28 = 1.4643, dans [0.9333, 1.7333] : 0.2690 sous la borne haute, en unites de ratio. */
    expect(rendu).toContain('Bande de ratio (B) | BTC/ETH 1.4643 | [0.9333, 1.7333] | 0.2690 de la borne haute');
    expect(lignes(renderDailyReport(INPUT).html).join('\n')).not.toContain('Bande de ratio');
  });
});

// --- Le lexique -------------------------------------------------------------

/**
 * Le rapport porte lui-meme les definitions de son vocabulaire : l'operateur le
 * lit sur son telephone, et n'a rien a ouvrir ailleurs.
 *
 * Deux garde-fous plutot qu'une relecture. **R3** refuse une entree morte — un
 * mot defini que le rapport n'imprime pas —, et c'est ce qui force le terme
 * d'une entree a etre ce que le corps affiche et non le nom savant de la chose.
 * **R5** tient l'inverse pour les entrees conditionnelles : elles suivent ce que
 * le rapport du jour imprime, sinon les neuf codes de refus seraient glosses tous
 * les jours pour des rejets qui n'arrivent pas en phase 1.
 *
 * Ce qu'aucun test ne peut dire, et qui reste un point de relecture : les
 * `reason` du noyau sont du texte libre, cites tels quels, et peuvent contenir
 * un mot que le lexique ne couvre pas.
 */
describe('R1 a R6 — le lexique vit dans le rapport, et n’y est ni mort ni muet', () => {
  /** Les deux moities du corps, separees au titre de la section. */
  function coupe(html: string): { readonly corps: string; readonly lexique: string } {
    const index = html.indexOf('>Lexique<');
    expect(index).toBeGreaterThan(-1);
    return { corps: html.slice(0, index), lexique: html.slice(index) };
  }

  const entrees = (html: string): readonly string[] =>
    lignes(coupe(html).lexique).slice(2);

  it('R1 — la section est la derniere du corps, tableau des trous compris', () => {
    for (const input of [INPUT, avecRun({ benchmarkGaps: [{ key: 'hold_btc_twr', code: 'EMPTY_SERIES', reason: 'aucun jour' }] })]) {
      const rendu = lignes(renderDailyReport(input).html);
      expect(rendu.indexOf('Lexique')).toBeGreaterThan(rendu.indexOf('Comparaison'));
      /* Rien apres : le titre de la derniere section est « Lexique », et aucun autre ne le suit. */
      const titres = rendu.filter((ligne) => /^(Distance|Decision|Allocation|Comparaison|Metriques|Lexique)/.test(ligne));
      expect(titres[titres.length - 1]).toBe('Lexique');
    }
  });

  it('R2 — chaque entree porte un terme et une phrase, aucune vide', () => {
    for (const entree of entrees(renderDailyReport(INPUT).html)) {
      const [terme = '', definition = ''] = entree.split(' | ');
      expect(terme.trim().length).toBeGreaterThan(0);
      expect(definition.trim().length).toBeGreaterThan(20);
      expect(definition.trim().endsWith('.')).toBe(true);
    }
  });

  it('R3 — aucune entree morte : chaque terme est imprime ailleurs dans le corps', () => {
    const { corps, lexique } = coupe(renderDailyReport(INPUT).html);
    const texte = lignes(corps).join('\n').toLowerCase();
    const termes = lignes(lexique)
      .slice(2)
      .map((entree) => (entree.split(' | ')[0] ?? '').toLowerCase());

    expect(termes.length).toBe(29);
    for (const terme of termes) expect(texte).toContain(terme);
  });

  it('R5 — les entrees conditionnelles suivent ce que le rapport du jour imprime', () => {
    /* Le cas nominal : quatre triggers NONE, aucun rejet. Une seule glose de trigger, aucune de refus. */
    const nominal = entrees(renderDailyReport(INPUT).html);
    expect(nominal.filter((entree) => entree.startsWith('NONE |'))).toHaveLength(1);
    expect(nominal.some((entree) => /^(CASH_BAND|RATIO_BAND|MIN_CASH|COOLDOWN) \|/.test(entree))).toBe(false);

    /* Un refus : son code est glose, et lui seul des neuf. */
    const rejete: ReportOutcome = {
      ...OUTCOMES[0]!,
      verdict: { status: 'REJECTED', rejections: [{ code: 'MIN_CASH', reason: 'cash projete trop bas' }] },
    };
    const avecRejet = entrees(renderDailyReport(avecRun({ outcomes: [rejete, ...OUTCOMES.slice(1)] })).html);
    expect(avecRejet.some((entree) => entree.startsWith('MIN_CASH |'))).toBe(true);
    expect(avecRejet.filter((entree) => /^(ASSET_NOT_ALLOWED|COOLDOWN|PRICE_SANITY) \|/.test(entree))).toHaveLength(0);

    /* Une alerte de drawdown : son entree apparait, et pas avant. */
    expect(nominal.some((entree) => entree.startsWith('alerte de drawdown |'))).toBe(false);
    const alerteDd = entrees(
      renderDailyReport(avecRun({ drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.2612'), tier: dec('-0.25'), reason: 'ALERTE_DRAWDOWN : recul a -26.12 %' } })).html,
    );
    expect(alerteDd.some((entree) => entree.startsWith('alerte de drawdown |'))).toBe(true);

    /* Le tableau des trous : la convention de nommage des cles est glosee avec lui, jamais sans. */
    expect(nominal.some((entree) => entree.startsWith('cle |'))).toBe(false);
    const troue = entrees(
      renderDailyReport(avecRun({ benchmarkGaps: [{ key: 'hold_btc_*', code: 'EMPTY_SERIES', reason: 'aucun jour de marche fourni' }] })).html,
    );
    expect(troue.some((entree) => entree.startsWith('cle |'))).toBe(true);
  });

  /**
   * Le corps est sans accent, comme les `reason` du noyau qu'il cite telles
   * quelles. C'est la contrainte la plus facile a violer de ce lot : on ecrit
   * vingt definitions en francais d'une traite, et « pondere » passe. La sonde
   * couvre donc **tout le HTML**, pas seulement la nouvelle section.
   */
  it('R6 — aucun caractere accentue dans le rapport rendu, lexique compris', () => {
    /* NFD decompose « e » accentue en « e » suivi d'une diacritique combinante ; ae et oe lies ne se decomposent pas. */
    const accentue = /[̀-ͯ]|[æœÆŒ]/;
    for (const input of [INPUT, avecRun({ benchmarkGaps: [{ key: 'hold_btc_*', code: 'EMPTY_SERIES', reason: 'aucun jour' }], drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.30'), tier: dec('-0.25'), reason: 'ALERTE_DRAWDOWN' } })]) {
      const mail = renderDailyReport(input);
      expect(mail.html.normalize('NFD')).not.toMatch(accentue);
      expect(mail.subject.normalize('NFD')).not.toMatch(accentue);
    }
    /* La sonde sait voir un accent : sans ce controle, une regex fausse rendrait le test vert pour toujours. */
    expect('pondere'.replace('e', 'é').normalize('NFD')).toMatch(accentue);
  });
});

// --- Le graphe --------------------------------------------------------------

/**
 * Une courbe, pas un chiffre : « comment le portefeuille a evolue depuis le
 * debut », d'un coup d'oeil. Faite de cellules de tableau, et jamais d'une
 * image — Gmail supprime `<svg>` du corps, une image distante est bloquee par
 * defaut, et une piece jointe serait un fichier a ouvrir.
 */
describe('R7 a R16 — le graphe du TWR cumule', () => {
  const TITRE = 'Evolution du portefeuille (TWR cumule)';

  /** Le corps d'une section : de la fin de son titre au titre suivant. */
  function corps(html: string, titre: string): string {
    const apres = html.split(`${titre}</h2>`)[1];
    expect(apres).toBeDefined();
    return (apres ?? '').split('<h2')[0] ?? '';
  }

  /** Le graphe rendu : toute sa section, titre exclu. */
  const graphe = (html: string): string => corps(html, TITRE);

  const hauteurs = (html: string): readonly string[] =>
    [...graphe(html).matchAll(/height:(\d+)px;background/g)].map(([, px]) => px ?? '');

  /** La position de chaque bloc dans le HTML : la valeur totale pour l'en-tete, le titre pour les sections. */
  function positions(html: string): readonly number[] {
    const blocs = ['>Valeur totale<', '>Distance au prochain declenchement<', `>${TITRE}<`, '>Decision du jour<'];
    const rangs = blocs.map((bloc) => html.indexOf(bloc));
    for (const rang of rangs) expect(rang).toBeGreaterThan(-1);
    return rangs;
  }

  const croissantes = (rangs: readonly number[]): boolean =>
    rangs.every((rang, i) => i === 0 || (rangs[i - 1] ?? Infinity) < rang);

  it('R7 — il est le troisieme bloc : en-tete, distance, graphe, puis la decision', () => {
    const html = renderDailyReport(INPUT).html;
    expect(croissantes(positions(html))).toBe(true);
    /* Sa section porte les barres et la note, rien d'autre. */
    expect(graphe(html)).toContain('<td style="width:4px');
    expect(graphe(html)).toContain('1 colonne = 1 photo');
    expect(graphe(html)).not.toContain('Max drawdown');
    /* Et pas ailleurs : une seule table de barres dans tout le rapport. */
    expect(html.split('table-layout:fixed')).toHaveLength(2);
  });

  it('R7 — la section « Comparaison » garde son tableau, sans le graphe', () => {
    const comparaison = corps(renderDailyReport(INPUT).html, 'Comparaison');
    /* Le tableau ouvre la section, sans rien avant lui. */
    expect(comparaison.startsWith('<table style="width:100%')).toBe(true);
    expect(comparaison).toContain('Max drawdown');
    expect(comparaison).not.toContain('table-layout:fixed');
    expect(comparaison).not.toContain('depuis la premiere photo, lu sur l');
  });

  it('R7 — graphe indisponible : la phrase occupe la meme place, sous la distance et avant la decision', () => {
    const html = renderDailyReport({ run: RUN, params: DEFAULT_REBALANCE_PARAMS, movements: SANS_MOUVEMENT }).html;
    expect(croissantes(positions(html))).toBe(true);
    expect(graphe(html)).toContain('Il apparaitra des le run suivant.');
    expect(corps(html, 'Comparaison')).not.toContain('Il apparaitra des le run suivant.');
  });

  it('R7 — alerte et resynchronisation restent au-dessus de l’en-tete, donc du graphe', () => {
    const html = renderDailyReport(
      avecRun({
        drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.2612'), tier: dec('-0.25'), reason: 'ALERTE_DRAWDOWN' },
        resync: { status: 'RESYNCHRONIZED', explainedByFlows: true, reason: 'ETAT_RESYNCHRONISE' },
      }),
    ).html;
    const entete = positions(html)[0] ?? -1;
    for (const tete of ['ALERTE_DRAWDOWN', 'Etat interne resynchronise']) {
      expect(html.indexOf(tete)).toBeGreaterThan(-1);
      expect(html.indexOf(tete)).toBeLessThan(entete);
    }
  });

  it('R8 — rien a charger : ni image, ni SVG, ni URL, sur le rapport entier', () => {
    const html = renderDailyReport(INPUT).html;
    for (const interdit of ['<img', '<svg', 'background-image', 'url(', 'http://', 'https://', '//']) {
      expect(html).not.toContain(interdit);
    }
  });

  it('R9 — il trace l’indice et jamais la valeur : doubler les valeurs ne change pas un octet', () => {
    const attendu = graphe(renderDailyReport(INPUT).html);
    const double = renderDailyReport({
      ...INPUT,
      run: { ...RUN, totalValue: dec('200000') as UsdcAmount },
      /* Et une valeur totale plantee dans chaque photo de la serie, qu'aucune forme ne permet de lire. */
      series: SERIE.map((photo) => ({ ...photo, benchmarks: { ...photo.benchmarks, total_value: dec('999999') } })),
    });
    expect(graphe(double.html)).toBe(attendu);
    /* La sonde n'est pas vide : la valeur a bien change ailleurs dans le rapport. */
    expect(double.html).toContain('200000.00 USDC');
  });

  it.each([1, 2, 89, 90, 91, 1_000, 5_000])(
    'R10 et R11 — %i photos : jamais plus de MAX_COLONNES, et la derniere est la plus recente',
    (n) => {
      const graph = twrGraph(serieDe(n));
      if (n < 2) {
        expect(graph.status).toBe('NONE');
        return;
      }
      expect(graph.status).toBe('DRAWN');
      if (graph.status !== 'DRAWN') return;
      expect(graph.columns.length).toBeLessThanOrEqual(MAX_COLONNES);
      expect(graph.columns.length).toBeGreaterThan(0);
      expect(graph.perColumn).toBe(Math.ceil(n / MAX_COLONNES));

      /* La derniere colonne porte la derniere photo, paquet incomplet ou non : c'est la propriete qui compte. */
      const derniere = graph.columns[graph.columns.length - 1];
      expect(derniere?.status === 'VALUE' && derniere.value.toFixed(6)).toBe(
        dec(String(n - 1)).div(10_000).toFixed(6),
      );
      /* Et l'echelle est bien celle des colonnes tracees, pas celle de toutes les photos. */
      expect(graph.high.eq(dec(String(n - 1)).div(10_000))).toBe(true);
    },
  );

  it('R12 — la note dit la periode et la resolution, et la resolution decroit avec l’age', () => {
    expect(graphe(renderDailyReport(INPUT).html)).toContain(
      '5 photo(s), du 2026-09-09 au 2026-09-13, 1 colonne = 1 photo.',
    );
    /* 200 photos : 3 photos par colonne, et la note le dit au pluriel. */
    const vieux = renderDailyReport({ ...INPUT, series: serieDe(200) });
    expect(graphe(vieux.html)).toContain('201 photo(s), du 2000-01-01 au 2026-09-13, 1 colonne = 3 photos.');
  });

  it('R13 — la note donne les deux bornes de l’echelle, et une serie plate ne divise pas par zero', () => {
    expect(graphe(renderDailyReport(INPUT).html)).toContain('Echelle de +10.00 % a +25.00 %');

    const plate = renderDailyReport({
      ...INPUT,
      run: { ...RUN, benchmarks: { ...BENCHMARKS, [PORTFOLIO_KEYS.index]: dec('1.10') } },
      series: [point('2026-09-11', '1.10'), point('2026-09-12', '1.10')],
    });
    expect(graphe(plate.html)).toContain('Echelle de +10.00 % a +10.00 %');
    expect(graphe(plate.html)).toContain('Serie plate : toutes les colonnes ont la meme hauteur.');
    expect([...new Set(hauteurs(plate.html))]).toEqual(['90']);
    expect(plate.html).not.toContain('NaN');
  });

  it('R14 — zero ou une photo : une phrase nommee, jamais un cadre vide', () => {
    /* Aucune serie lue : le rendu compose le point du jour, il reste seul. */
    const premier = renderDailyReport({ run: RUN, params: DEFAULT_REBALANCE_PARAMS, movements: SANS_MOUVEMENT });
    expect(graphe(premier.html)).toContain('1 photo(s) dans l');
    expect(graphe(premier.html)).toContain('Il apparaitra des le run suivant.');
    expect(graphe(premier.html)).not.toContain('<td');

    /* Zero photo ne peut pas sortir du rendu, qui compose toujours le point du jour ; la fonction le tient quand meme. */
    expect(twrGraph([]).status).toBe('NONE');
    /* Et une serie dont aucune photo ne porte d'indice ne fabrique pas un cadre vide non plus. */
    const muette = twrGraph([point('2026-09-11'), point('2026-09-12')]);
    expect(muette.status === 'NONE' && muette.reason).toContain("ne porte d'indice de croissance exploitable");
  });

  it('R15 — une photo sans indice laisse sa colonne vide, et la note les compte', () => {
    const troue = renderDailyReport({
      ...INPUT,
      series: [point('2026-09-10', '1.10'), point('2026-09-11'), point('2026-09-12', '1.20')],
    });
    /* Quatre colonnes, trois barres : celle du 11 est vide, ni interpolee ni mise a zero. */
    expect(graphe(troue.html).match(/<td /g)).toHaveLength(4);
    expect(hauteurs(troue.html)).toEqual(['1', '60', '90']);
    expect(graphe(troue.html)).toContain('1 colonne(s) vide(s)');
    expect(graphe(troue.html)).toContain('<td style="width:4px;padding:0 1px 0 0;vertical-align:bottom"></td>');
    /* Aucune colonne de hauteur nulle : elle serait indiscernable d'une colonne vide. */
    expect(hauteurs(troue.html)).not.toContain('0');
  });

  it('R16 — un second run du meme jour rend exactement le meme graphe', () => {
    const premier = renderDailyReport(INPUT);
    /* Au second run, la photo du jour est deja en base : la serie lue la porte. */
    const second = renderDailyReport({
      ...INPUT,
      series: [...SERIE, { runDate: RUN.runDate, benchmarks: BENCHMARKS }],
    });
    expect(graphe(second.html)).toBe(graphe(premier.html));
  });
});

/**
 * Le rapport est en dernier lieu un courrier, et Gmail coupe au-dela d'environ
 * 102 ko en affichant « Afficher le message entier ». Ce qu'il couperait, c'est
 * le lexique, qui est la derniere section. La borne de `MAX_COLONNES` est ce qui
 * empeche le graphe d'y mener ; cette sonde la mesure plutot que de faire
 * confiance au raisonnement.
 *
 * Delai cible plutot que global : rendre 5 000 photos reste rapide en `npm test`
 * mais passe par v8 sous `npm run test:coverage`, et un test bloque ailleurs dans
 * la suite doit continuer d'echouer en 5 s. Voir docs/marge-des-delais.md.
 */
describe('R17 — 5 000 photos tiennent loin sous la coupure de Gmail', { timeout: 30_000 }, () => {
  it('rend le rapport entier sous 100 000 caracteres', () => {
    const mail = renderDailyReport({ ...INPUT, series: serieDe(5_000) });
    expect(mail.html.length).toBeLessThan(100_000);
    /* Et le graphe est bien la : une sonde de taille passerait aussi sur un rapport ampute. */
    expect(mail.html).toContain('5001 photo(s)');
    expect(mail.html).toContain('Lexique');
  });
});

// --- E28 : les ordres du jour -----------------------------------------------

describe('E28 — le rapport distingue place, execute, partiel et non execute, et cite les frais reels', () => {
  const rendu = (): readonly string[] => lignes(renderDailyReport(avecRun({ executions: [EXECUTION] })).html);

  it('compte chaque etat a part : quatre places, un de chaque, et les deux refus separes', () => {
    const section = rendu();
    const debut = section.indexOf('Ordres du jour');
    expect(section.slice(debut, debut + 19)).toEqual([
      'Ordres du jour',
      'Ordres | Nombre',
      'Place | 4',
      'Execute | 1',
      'Partiel | 1',
      'Non execute | 1',
      'Statut non lu | 1',
      'Rejete (post-only) | 1',
      'Rejete (autre motif) | 1',
      /* 4.2042 + 1.5 + 0, et l'ordre non lu n'y entre pas : ses frais sont inconnus, pas nuls. */
      'Frais reels | 5.70 USDC',
      'Jambe | Limite | Etat | Frais ou motif',
      'SELL BTC 0.14000000 | 50050.00 USDC | Execute | 4.20 USDC',
      'SELL BTC 0.14000000 | 50050.00 USDC | Partiel (0.05000000) | 1.50 USDC',
      'BUY BTC 0.14000000 | 50050.00 USDC | Non execute | 0.00 USDC',
      'BUY BTC 0.14000000 | 50050.00 USDC | Statut non lu | inconnus',
      'BUY BTC 0.14000000 | 50050.00 USDC | Rejete (post-only) | INVALID_LIMIT_PRICE_POST_ONLY',
      'SELL BTC 0.14000000 | 50050.00 USDC | Rejete (autre motif) | INSUFFICIENT_FUND',
      "Attention : au moins un ordre n'a pas abouti normalement. Voir les lignes colorees ci-dessus.",
      "Etat lu juste apres le placement : un ordre limit au repos n'est en general pas encore execute, et la suite se lit les jours suivants. Aucune jambe refusee n'est replacee dans le run.",
    ]);
  });

  it('reste sans accent, sans ressource distante, et son lexique n’a aucune entree morte', () => {
    const html = renderDailyReport(avecRun({ executions: [EXECUTION] })).html;
    expect(html.normalize('NFD')).not.toMatch(/[̀-ͯ]|[æœÆŒ]/);
    for (const interdit of ['<img', '<svg', 'url(', 'http']) expect(html).not.toContain(interdit);
    const index = html.indexOf('>Lexique<');
    const corps = lignes(html.slice(0, index)).join('\n').toLowerCase();
    for (const entree of lignes(html.slice(index)).slice(2)) {
      expect(corps).toContain((entree.split(' | ')[0] ?? '').toLowerCase());
    }
  });
});

/**
 * Les derniers mouvements : un historique court, pas le flux du jour. La section
 * est la **tous les jours** — avec le tableau, avec la phrase qui dit qu'il n'y en
 * a pas, ou avec celle qui dit que la lecture a echoue —, parce qu'une section
 * qui disparait ne dit pas laquelle des trois est vraie.
 *
 * L'ordre et la borne de chaque source sont ceux des requetes, sondes contre
 * Postgres dans `test/adapters/db.test.ts` ; la fusion des deux, le tri par
 * instant et la coupe sont ici, fonction pure du rendu.
 */
describe('Derniers mouvements', () => {
  /** Les lignes de la section, titre compris, jusqu'au titre suivant. */
  function mouvements(input: DailyReportInput): readonly string[] {
    const rendu = lignes(renderDailyReport(input).html);
    const debut = rendu.indexOf('Derniers mouvements');
    expect(debut).toBeGreaterThan(-1);
    return rendu.slice(debut, rendu.indexOf('Lexique', debut));
  }

  const NOTE_MOUVEMENTS = 'Les 8 plus recents au plus, apports, retraits et ordres executes confondus, du plus recent au plus ancien, quelle que soit leur date. Montant vu du cash : un retrait ou un achat est negatif, un apport ou une vente positif. Un ordre compte pour sa quantite executee au prix moyen, hors frais ; en cours, il est encore au carnet et date de sa creation.';

  it('rend flux et ordres en un tableau : achat negatif, vente positive, frais en detail, ordre ouvert en cours', () => {
    const recus = lus(
      [
        flux('2026-09-27T09:00:00Z', '-300', 'retrait vers le compte courant'),
        flux('2026-09-26T08:00:00Z', '1000', 'virement du compte courant'),
        flux('2025-12-31T10:00:00Z', '5000.12345678', 'apport <initial>'),
      ],
      [
        ordre('2026-09-28T07:00:00Z', 'BUY', 'ETH', '0.5', '2400.10', null, { open: true }),
        ordre('2026-09-26T09:30:00Z', 'BUY', 'BTC', '0.01', '41230', '0.25'),
        ordre('2026-08-02T11:00:00Z', 'SELL', 'ETH', '1.23456789', '3210.5', '1.9876'),
      ],
    );
    expect(mouvements({ ...INPUT, movements: recus })).toEqual([
      'Derniers mouvements',
      'Date | Mouvement | Montant | Detail',
      '2026-09-28 | Achat ETH (en cours) | -1200.05 USDC | 0.50000000 ETH a 2400.10 USDC, frais inconnus',
      '2026-09-27 | Retrait | -300.00 USDC | retrait vers le compte courant',
      '2026-09-26 | Achat BTC | -412.30 USDC | 0.01000000 BTC a 41230.00 USDC, frais 0.25 USDC',
      '2026-09-26 | Apport | 1000.00 USDC | virement du compte courant',
      '2026-08-02 | Vente ETH | 3963.58 USDC | 1.23456789 ETH a 3210.50 USDC, frais 1.99 USDC',
      '2025-12-31 | Apport | 5000.12 USDC | apport <initial>',
      NOTE_MOUVEMENTS,
    ]);
  });

  it('un flux sans note porte un tiret', () => {
    expect(mouvements({ ...INPUT, movements: lus([flux('2026-06-15T10:00:00Z', '-50.25')]) })[2]).toBe(
      '2026-06-15 | Retrait | -50.25 USDC | —',
    );
  });

  it('fusionne huit flux et huit ordres et n’en garde que les huit plus recents, quel que soit l’ordre recu', () => {
    const jours = ['01', '02', '03', '04', '05', '06', '07', '08'];
    const huitFlux = jours.map((j) => flux(`2026-09-${j}T10:00:00Z`, '100'));
    const huitOrdres = jours.map((j) => ordre(`2026-09-${j}T12:00:00Z`, 'SELL', 'BTC', '0.001', '60000', '0.1'));
    const attendu = ['08', '07', '06', '05'].flatMap((j) => [`ubac-2026-09-${j}T12:00:00Z`, `flux-2026-09-${j}T10:00:00Z`]);
    const identifiants = (cashFlows: readonly ReportCashFlow[], orders: readonly ReportExecutedOrder[]): readonly string[] =>
      journal(cashFlows, orders).map((m) => (m.kind === 'FLUX' ? m.flux.id : m.ordre.clientOrderId));

    expect(DERNIERS_MOUVEMENTS).toBe(8);
    expect(identifiants([...huitFlux].reverse(), [...huitOrdres].reverse())).toEqual(attendu);
    expect(identifiants(huitFlux, huitOrdres)).toEqual(attendu);
  });

  it('a instant egal, le flux passe avant l’ordre, puis l’identifiant decroissant, comme dans la base', () => {
    const instant = '2026-09-20T07:00:00Z';
    const cashFlows = [flux(instant, '10', null, 'a'), flux(instant, '20', null, 'b')];
    const orders = [ordre(instant, 'BUY', 'BTC', '1', '1', '0', { id: 'ubac-a' }), ordre(instant, 'BUY', 'BTC', '1', '1', '0', { id: 'ubac-b' })];
    const identifiants = (f: readonly ReportCashFlow[], o: readonly ReportExecutedOrder[]): readonly string[] =>
      journal(f, o).map((m) => (m.kind === 'FLUX' ? m.flux.id : m.ordre.clientOrderId));

    expect(identifiants(cashFlows, orders)).toEqual(['b', 'a', 'ubac-b', 'ubac-a']);
    expect(identifiants([...cashFlows].reverse(), [...orders].reverse())).toEqual(['b', 'a', 'ubac-b', 'ubac-a']);
  });

  it('des ordres seuls font un journal', () => {
    expect(mouvements({ ...INPUT, movements: lus([], [ordre('2026-09-12T07:05:00Z', 'SELL', 'BTC', '0.1', '60000.005', '1')]) }).slice(1, 3)).toEqual([
      'Date | Mouvement | Montant | Detail',
      '2026-09-12 | Vente BTC | 6000.00 USDC | 0.10000000 BTC a 60000.01 USDC, frais 1.00 USDC',
    ]);
  });

  it('sans mouvement enregistre, une ligne le dit et la section reste', () => {
    expect(mouvements({ ...INPUT, movements: SANS_MOUVEMENT })).toEqual([
      'Derniers mouvements',
      'Aucun mouvement enregistre.',
    ]);
  });

  it('une lecture en echec se dit a la place de la liste, motif echappe', () => {
    const html = renderDailyReport({
      ...INPUT,
      movements: { status: 'UNREADABLE', reason: 'connexion <refusee>' },
    }).html;
    expect(html).toContain('connexion &lt;refusee&gt;');
    expect(mouvements({ ...INPUT, movements: { status: 'UNREADABLE', reason: 'connexion refusee' } })).toEqual([
      'Derniers mouvements',
      "Les derniers mouvements n'ont pas pu etre lus : connexion refusee. Le reste du rapport n'en depend pas.",
    ]);
  });

  it('se place avant le lexique, sans accent, et nomme le terme que le lexique glose', () => {
    for (const movements of [MOUVEMENTS, SANS_MOUVEMENT, { status: 'UNREADABLE', reason: 'panne' } as const]) {
      const html = renderDailyReport({ ...INPUT, movements }).html;
      const rendu = lignes(html);
      expect(rendu.indexOf('Derniers mouvements')).toBeGreaterThan(rendu.indexOf('Comparaison'));
      expect(rendu.indexOf('Derniers mouvements')).toBeLessThan(rendu.indexOf('Lexique'));
      expect(html.normalize('NFD')).not.toMatch(/[̀-ͯ]|[æœÆŒ]/);
      expect(rendu.some((ligne) => ligne.startsWith('mouvement | '))).toBe(true);
    }
  });
});

// --- S6 : la couleur se prouve sur le HTML rendu ----------------------------

/**
 * Les rendus que la couleur devra tous garder lisibles. Chaque cas porte ce qu'il
 * vise (`vise`, une sous-chaine d'une ligne du texte) : une fixture qui cesserait
 * de produire le chiffre dont elle porte le nom ferait taire un cas sans qu'il
 * rougisse. Les noms sont ceux des fichiers de `__snapshots__/texte/`.
 */
interface CasDeMatrice {
  readonly cas: string;
  readonly input: DailyReportInput;
  readonly vise: string;
}

const poidsDe = (btc: string, eth: string, usdc: string): Pick<CompletedRun, 'weights'> => ({
  weights: { BTC: poids(btc), ETH: poids(eth), USDC: poids(usdc) },
});
const ARME: RebalanceParams = { ...DEFAULT_REBALANCE_PARAMS, ratioBandEnabled: true };

const JAMBES: Intent['legs'] = [
  { asset: 'BTC', quote: 'USDC', side: 'SELL', amount: dec('4000') as UsdcAmount, limitPrice: PRICES.BTC },
  { asset: 'ETH', quote: 'USDC', side: 'BUY', amount: dec('1500') as UsdcAmount, limitPrice: PRICES.ETH },
];
const declenche = (strategy: ReportOutcome['strategy']): Intent => ({
  ...intent(strategy, 'poids USDC au-dessus de la borne haute : retour a la cible'),
  trigger: 'CASH_BAND',
  legs: JAMBES,
});
const REJET_SANITY: Verdict = {
  status: 'REJECTED',
  rejections: [{ code: 'PRICE_SANITY', reason: 'prix de decision a plus de 2 % du mid' }],
};
/** Le jour ou CASH_BAND tire : la production avec le verdict donne, l'ombre du ratio avec le meme declenchement. */
const AVEC_DECLENCHEMENT = (verdict: Verdict): readonly ReportOutcome[] => [
  { ...OUTCOMES[0]!, intent: declenche('rebalance'), verdict },
  { ...OUTCOMES[1]!, intent: declenche('rebalance_ab') },
  ...OUTCOMES.slice(2),
];

const execution = (ordres: ReportExecution['ordres'], rejets: ReportExecution['rejets'] = []): DailyReportInput =>
  avecRun({ executions: [{ strategy: 'rebalance', ordres, rejets }] });
const etat = (e: ReportExecution['ordres'][number]['etat']): ReportExecution['ordres'] =>
  EXECUTION.ordres.filter((o) => o.etat === e);

const MOTIF_RESYNC =
  "ETAT_RESYNCHRONISE : USDC : 32100 sur l'exchange contre 30000 en interne, explique par 2100 USDC de flux enregistres depuis la photo. Jour de resynchronisation : le run refuse d'executer (O6).";
const MOTIF_MID =
  'RECALCUL_AU_MID : decision de production recalculee sur le mid en direct (BTC -4.6000 %, ETH -5.3000 % depuis la cloture) ; a la cloture elle proposait CASH_BAND, 2 jambe(s)';

/** Le P&L d'un jour : l'indice du jour et celui de la veille, tout le reste du nominal. */
const avecIndices = (aujourdhui: string, veille: string): DailyReportInput => ({
  ...INPUT,
  run: { ...RUN, benchmarks: { ...BENCHMARKS, [PORTFOLIO_KEYS.index]: dec(aujourdhui) } },
  previous: { runDate: '2026-09-12', benchmarks: { [PORTFOLIO_KEYS.index]: dec(veille) } },
});

const MATRICE: readonly CasDeMatrice[] = [
  { cas: 'nominal', input: INPUT, vise: '2.00 pt de la borne haute' },
  { cas: 'cash-proche-haut', input: avecRun(poidsDe('0.4099', '0.28', '0.3101')), vise: '1.99 pt de la borne haute' },
  { cas: 'cash-proche-bas', input: avecRun(poidsDe('0.4249', '0.30', '0.2751')), vise: '0.51 pt de la borne basse' },
  { cas: 'cash-sur-borne-haute', input: avecRun(poidsDe('0.37', '0.30', '0.33')), vise: 'sur la borne haute' },
  { cas: 'cash-sur-borne-basse', input: avecRun(poidsDe('0.43', '0.30', '0.27')), vise: 'sur la borne basse' },
  {
    cas: 'franchie-ecart-5-pile',
    input: avecRun(poidsDe('0.38', '0.27', '0.35')),
    vise: 'USDC | 31000.00000000 | 35.00 % | 30.00 % | +5.00 %',
  },
  { cas: 'franchie-ecart-au-dessus-de-5', input: avecRun(poidsDe('0.3624', '0.28', '0.3576')), vise: '+5.76 %' },
  { cas: 'ecart-sous-5', input: avecRun(poidsDe('0.3601', '0.29', '0.3499')), vise: '+4.99 %' },
  { cas: 'ecart-negatif-au-dessus-de-5', input: avecRun(poidsDe('0.45', '0.24', '0.31')), vise: '24.00 % | 30.00 % | -6.00 %' },
  { cas: 'ratio-arme-loin', input: { ...INPUT, params: ARME }, vise: '0.2690 de la borne haute' },
  { cas: 'ratio-arme-proche', input: { ...avecRun(poidsDe('0.425', '0.25', '0.325')), params: ARME }, vise: '0.0333 de la borne haute' },
  { cas: 'ratio-arme-franchi', input: { ...avecRun(poidsDe('0.50', '0.20', '0.30')), params: ARME }, vise: 'Bande de ratio (B) | BTC/ETH 2.5000' },
  {
    cas: 'declenchement-accepte',
    input: avecRun({ ...poidsDe('0.3624', '0.28', '0.3576'), outcomes: AVEC_DECLENCHEMENT(ACCEPTE) }),
    vise: 'rebalance | CASH_BAND | 2 jambe(s) | ACCEPTED',
  },
  {
    cas: 'rejet-prix-et-ombre-cash-band',
    input: avecRun({ ...poidsDe('0.3624', '0.28', '0.3576'), outcomes: AVEC_DECLENCHEMENT(REJET_SANITY) }),
    vise: 'rebalance | CASH_BAND | 2 jambe(s) | REJECTED:PRICE_SANITY',
  },
  { cas: 'ordres-six-etats', input: avecRun({ executions: [EXECUTION] }), vise: 'Rejete (autre motif) | INSUFFICIENT_FUND' },
  { cas: 'ordres-executes', input: execution([...etat('EXECUTE'), ...etat('PARTIEL')]), vise: 'Partiel (0.05000000)' },
  { cas: 'ordres-non-execute-seul', input: execution(etat('NON_EXECUTE')), vise: 'Non execute | 0.00 USDC' },
  { cas: 'ordres-post-only-seul', input: execution([], EXECUTION.rejets.filter((r) => r.postOnly)), vise: 'Rejete (post-only) | 1' },
  { cas: 'ordres-statut-non-lu-seul', input: execution(etat('NON_LU')), vise: 'Statut non lu | inconnus' },
  { cas: 'ordres-autre-motif-seul', input: execution([], EXECUTION.rejets.filter((r) => !r.postOnly)), vise: 'Rejete (autre motif) | 1' },
  {
    cas: 'alerte-drawdown',
    input: avecRun({ drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.2612'), tier: dec('-0.25'), reason: 'ALERTE_DRAWDOWN : recul a -26.12 %' } }),
    vise: 'ALERTE_DRAWDOWN : recul a -26.12 %',
  },
  {
    cas: 'alerte-drawdown-palier',
    input: avecRun({
      drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.3640'), tier: dec('-0.35'), reason: 'ALERTE_DRAWDOWN : texte du franchissement' },
    }),
    vise: 'ALERTE — recul -36.40 % depuis le plus haut, nouveau palier -35 %.',
  },
  {
    cas: 'mention-drawdown',
    input: avecRun({
      drawdownAlert: {
        status: 'SIGNALED',
        drawdown: dec('-0.2617'),
        tier: dec('-0.25'),
        nextTier: dec('-0.35'),
        mention:
          "Recul -26.17 % depuis le plus haut, sous le seuil d'alerte de -25 % : deja signale, prochain palier a -35 %.",
      },
    }),
    vise: "Recul -26.17 % depuis le plus haut, sous le seuil d'alerte de -25 % : deja signale, prochain palier a -35 %.",
  },
  {
    cas: 'resynchronisation-expliquee',
    input: avecRun({ resync: { status: 'RESYNCHRONIZED', explainedByFlows: true, reason: MOTIF_RESYNC } }),
    vise: 'Etat interne resynchronise, ecart explique',
  },
  {
    cas: 'recalcul-au-mid',
    input: avecRun({
      liveRecompute: { status: 'RECOMPUTED', reason: MOTIF_MID },
      outcomes: OUTCOMES.map((o) =>
        o.isShadow ? o : { ...o, intent: { ...o.intent, weightsBefore: { ...WEIGHTS, USDC: poids('0.3576') } } },
      ),
    }),
    vise: 'Poids USDC de la production au mid : 35.76 %',
  },
  { cas: 'pnl-negatif', input: avecIndices('0.90', '0.95'), vise: '100000.00 USDC | -5.26 % | -10.00 %' },
  { cas: 'pnl-nul', input: avecIndices('1', '1'), vise: '100000.00 USDC | +0.00 % | +0.00 %' },
  {
    cas: 'degrade-sans-veille-ni-serie',
    input: { run: RUN, params: DEFAULT_REBALANCE_PARAMS, movements: SANS_MOUVEMENT },
    vise: 'Graphe indisponible',
  },
  {
    cas: 'degrade-metriques-absentes',
    input: avecRun({
      benchmarks: { [PORTFOLIO_KEYS.index]: dec('1.25') },
      benchmarkGaps: [
        { key: 'hold_btc_*', code: 'EMPTY_SERIES', reason: 'aucun jour de marche fourni' },
        { key: HOLD_5050_KEYS.sharpe, code: 'WINDOW_INCOMPLETE', reason: 'fenetre de 90 rendements non pleine' },
      ],
      drawdown: { status: 'UNAVAILABLE', code: 'NO_PREVIOUS_SNAPSHOT', reason: 'aucune photo anterieure' },
    }),
    vise: 'Recul actuel depuis le plus haut : indisponible',
  },
  {
    cas: 'degrade-mouvements-illisibles',
    input: { ...INPUT, movements: { status: 'UNREADABLE', reason: 'connexion refusee' } },
    vise: "Les derniers mouvements n'ont pas pu etre lus",
  },
  { cas: 'distance-indefinie', input: avecRun(poidsDe('0.41', '0.28', 'NaN')), vise: 'indisponible — valeur NaN' },
];

/** Plus que n'en porte la plus courte des tables : un parcours qui n'en verrait que quelques-uns serait aveugle. */
const TEXTES_AU_MOINS = 100;

describe('S6 — la couleur se prouve sur le HTML rendu, cas par cas', () => {
  it('la matrice est faite de cas distincts, nommes pour leur fichier, et chacun vise ce qu’il dit', () => {
    expect(MATRICE.length).toBeGreaterThanOrEqual(28);
    expect(new Set(MATRICE.map((c) => c.cas)).size).toBe(MATRICE.length);
    for (const { cas, input, vise } of MATRICE) {
      expect(cas).toMatch(/^[a-z0-9-]+$/);
      expect(lignes(renderDailyReport(input).html).some((ligne) => ligne.includes(vise)), cas).toBe(true);
    }
  });

  describe.each(MATRICE)('$cas', ({ cas, input }) => {
    const html = renderDailyReport(input).html;

    it('structure et contraste : balisage permis, #rrggbb partout, fond et couleur ensemble, 4.5:1', () => {
      expect(defauts(html)).toEqual([]);
      expect(parcourir(html).textes.length).toBeGreaterThan(TEXTES_AU_MOINS);
    });

    /* Le texte d'aujourd'hui, enregistre avant toute couleur : celui d'apres n'en differe que par les quatre mots ajoutes. */
    it('texte de reference : retirer balises et styles redonne le texte d’aujourd’hui', async () => {
      await expect(`${sansMotsAjoutes(lignes(html)).join('\n')}\n`).toMatchFileSnapshot(`__snapshots__/texte/${cas}.txt`);
    });
  });
});

describe('S6 — les controles mordent', () => {
  const dans = (corps: string): string => `<div style="color:#16191d">${corps}</div>`;

  it('un texte a 4.48:1 est refuse, un texte a 4.54:1 passe', () => {
    expect(ratio('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
    expect(defauts(dans('<span style="color:#777777">gris</span>')).join()).toContain('#777777 sur #ffffff fait 4.48:1');
    expect(defauts(dans('<span style="color:#767676">gris</span>'))).toEqual([]);
    expect(ratio('#000000', '#ffffff')).toBeCloseTo(21, 5);
  });

  it('la paire d’un texte est celle de l’ancetre le plus proche, couleur et fond separement', () => {
    const html = '<table><tr><td style="background:#fdecec;color:#5c1410"><b><span style="color:#fdecec">x</span></b></td></tr></table>';
    expect(parcourir(html).textes).toEqual([{ texte: 'x', couleur: '#fdecec', fond: '#fdecec' }]);
    expect(defauts(html).join()).toContain('#fdecec sur #fdecec fait 1.00:1');
    expect(parcourir('<p>a</p>').textes).toEqual([{ texte: 'a', couleur: '#16191d', fond: '#ffffff' }]);
  });

  it('un fond sans couleur est refuse', () => {
    expect(defauts('<table><tr><td style="background:#fff4db">x</td></tr></table>').join()).toContain(
      'pose le fond #fff4db sans poser sa couleur',
    );
    expect(defauts('<table><tr><td style="background:#fff4db;color:#4d3500">x</td></tr></table>')).toEqual([]);
    /* Le texte d'un descendant ne suffit pas : la couleur doit etre posee avec le fond, sur le meme element. */
    expect(defauts('<td style="background:#fff4db"><span style="color:#4d3500">x</span></td>').join()).toContain('sans poser sa couleur');
  });

  it('un fond sans texte n’est admis que sur une barre du graphe, et la barre doit tenir 3:1 sur blanc', () => {
    expect(defauts('<td style="background:#eef1f5"></td>').join()).toContain("n'est pas une barre du graphe");
    expect(defauts('<div style="background:#1e7a46"></div>').join()).toContain("n'est pas une barre du graphe");
    expect(defauts('<div style="height:40px;background:#1e7a46"></div>')).toEqual([]);
    expect(defauts('<div style="height:40px;background:#b3261e"></div>')).toEqual([]);
    expect(defauts('<div style="height:40px;background:#cccccc"></div>').join()).toContain('barre #cccccc sous 3:1 sur blanc');
  });

  it('une bordure en #rrggbb n’est pas une couleur de texte, et le nom de la propriete est compare en entier', () => {
    const html = '<div style="border-left:3px solid #c0392b;color:#16191d">x</div>';
    expect(defauts(html)).toEqual([]);
    expect(parcourir('<div style="border-left:3px solid #c0392b">x</div>').textes[0]?.couleur).toBe('#16191d');
    /* `background-color` n'est pas `background` : sans fond reconnu, aucune regle de fond ne s'applique. */
    expect(parcourir('<div style="background-color:#ff0000">x</div>').textes[0]?.fond).toBe('#ffffff');
    expect(defauts('<div style="border-bottom:1px solid #eceef1">x</div>')).toEqual([]);
  });

  it('background-color et bgcolor= sont refuses : le design ne pose un fond que par `background:`', () => {
    for (const interdit of [
      '<td style="background-color:#fff4db;color:#4d3500">x</td>',
      '<td style="color:#4d3500;background-image:none">x</td>',
      '<table bgcolor="#fff4db"><tr><td>x</td></tr></table>',
      "<td BGCOLOR='#fff4db'>x</td>",
    ]) {
      expect(defauts(interdit).join(), interdit).toContain('balisage interdit');
    }
    expect(defauts('<td style="background:#fff4db;color:#4d3500">x</td>')).toEqual([]);
  });

  it('un style entre guillemets simples est lu comme un style entre guillemets doubles', () => {
    expect(parcourir("<td style='color:#777777'>x</td>").textes).toEqual([{ texte: 'x', couleur: '#777777', fond: '#ffffff' }]);
    expect(defauts("<td style='color:#777777'>x</td>").join()).toContain('#777777 sur #ffffff fait 4.48:1');
    expect(defauts("<td style='background:#fff4db'>x</td>").join()).toContain('sans poser sa couleur');
    expect(defauts("<td style='background:#fff4db;color:#4d3500'>x</td>")).toEqual([]);
    expect(defauts("<td style = 'color:red'>x</td>").join()).toContain("n'est pas un #rrggbb");
    /* Ni guillemets : la valeur ne se delimite pas, le style n'est pas lisible, le rendu est refuse. */
    expect(defauts('<td style=color:#777777>x</td>').join()).toContain('balisage interdit');
  });

  it('toute couleur est un #rrggbb en minuscules', () => {
    for (const valeur of ['red', '#fff', '#ABCDEF', 'rgb(0,0,0)', '#16191d !important']) {
      expect(defauts(`<div style="color:${valeur}">x</div>`).join(), valeur).toContain("n'est pas un #rrggbb");
    }
    expect(defauts('<div style="background:#16191d;color:#ffffff">x</div>')).toEqual([]);
  });

  it('ni <style>, ni class, ni <script>, ni <img>', () => {
    for (const interdit of ['<style>p{}</style>', '<p class="a">x</p>', '<script>1</script>', '<img src="a">']) {
      expect(defauts(interdit).join(), interdit).toContain('balisage interdit');
    }
    expect(defauts('<p>x</p>')).toEqual([]);
  });

  it('la pile de balises : <br> n’a pas de fermeture, toute autre fermeture doit correspondre', () => {
    expect(parcourir('<p>a<br>b</p>').textes.map((t) => t.texte)).toEqual(['a', 'b']);
    expect(() => parcourir('<p>a</div>')).toThrow('</div> ferme <p>');
    expect(() => parcourir('<p><b>a</p></b>')).toThrow('</p> ferme <b>');
    expect(() => parcourir('a</p>')).toThrow('ferme rien');
    expect(() => parcourir('<div><p>a</p>')).toThrow('jamais ferme');
  });

  describe('sansMotsAjoutes — quatre regles, chacune retire son mot et rien d’autre', () => {
    it('« ALERTE — » en tete de ligne', () => {
      expect(sansMotsAjoutes(['ALERTE — ALERTE_DRAWDOWN : recul a -26.12 %'])).toEqual(['ALERTE_DRAWDOWN : recul a -26.12 %']);
      expect(sansMotsAjoutes(['Un ALERTE — au milieu', 'ALERTE sans tiret'])).toEqual(['Un ALERTE — au milieu', 'ALERTE sans tiret']);
    });

    it('« — proche » en fin de ligne « Bande de … », et « franchie — … » reste intacte', () => {
      const proche = 'Bande de cash (A) | USDC 31.01 % | [27.00 %, 33.00 %] | 1.99 pt de la borne haute — proche';
      const franchie = 'Bande de cash (A) | USDC 35.76 % | [27.00 %, 33.00 %] | franchie — 2.76 pt au-dela de la borne haute';
      const sur = 'Bande de cash (A) | USDC 33.00 % | [27.00 %, 33.00 %] | sur la borne haute — la bande est fermee, le moindre pas au-dela declenche';
      expect(sansMotsAjoutes([proche])).toEqual(['Bande de cash (A) | USDC 31.01 % | [27.00 %, 33.00 %] | 1.99 pt de la borne haute']);
      expect(sansMotsAjoutes([franchie, sur])).toEqual([franchie, sur]);
      expect(sansMotsAjoutes(['Une note — proche'])).toEqual(['Une note — proche']);
    });

    it('« !» en fin de ligne d’allocation BTC, ETH ou USDC', () => {
      for (const actif of ['BTC', 'ETH', 'USDC']) {
        expect(sansMotsAjoutes([`${actif} | 0.5 | 35.76 % | 30.00 % | +5.76 % !`])).toEqual([`${actif} | 0.5 | 35.76 % | 30.00 % | +5.76 %`]);
      }
      expect(sansMotsAjoutes(['BTC | 0.5 | 41.00 % | 40.00 % | +1.00 %', 'Un cri !', 'Hold BTC | +1.00 % !'])).toEqual([
        'BTC | 0.5 | 41.00 % | 40.00 % | +1.00 %',
        'Un cri !',
        'Hold BTC | +1.00 % !',
      ]);
    });

    it('la phrase de l’encadre ATTENTION, en entier et seule', () => {
      const phrase = "Attention : au moins un ordre n'a pas abouti normalement. Voir les lignes colorees ci-dessus.";
      expect(sansMotsAjoutes(['avant', phrase, 'apres'])).toEqual(['avant', 'apres']);
      expect(sansMotsAjoutes(["Attention : au moins un ordre n'a pas abouti normalement."])).toEqual([
        "Attention : au moins un ordre n'a pas abouti normalement.",
      ]);
    });

    /*
     * Un oracle indépendant de `sansMotsAjoutes` : chaque mot est retire a son endroit exact, par une regle ancree sur la forme
     * de sa ligne, et le nombre de mots retires par cas est ecrit en dur. Une cinquieme regle, ou une regle qui mangerait plus
     * qu'elle ne doit, fait echouer l'un des deux ; une simple idempotence ne ferait echouer ni l'un ni l'autre.
     */
    const MOTS_PAR_CAS: Readonly<Record<string, { alerte?: number; proche?: number; marque?: number; attention?: number }>> = {
      'cash-proche-haut': { proche: 1 },
      'cash-proche-bas': { proche: 1 },
      'franchie-ecart-5-pile': { marque: 1 },
      'franchie-ecart-au-dessus-de-5': { marque: 1 },
      'ecart-negatif-au-dessus-de-5': { marque: 2 },
      'ratio-arme-proche': { proche: 2, marque: 1 },
      'ratio-arme-franchi': { marque: 2 },
      'declenchement-accepte': { marque: 1 },
      'rejet-prix-et-ombre-cash-band': { marque: 1 },
      'ordres-six-etats': { attention: 1 },
      'ordres-statut-non-lu-seul': { attention: 1 },
      'ordres-autre-motif-seul': { attention: 1 },
      'alerte-drawdown': { alerte: 1 },
      'alerte-drawdown-palier': { alerte: 1 },
    };

    it('sur le texte rendu de chaque cas, elles retirent exactement les mots ajoutes, a leur place', () => {
      const ATTENTION = "Attention : au moins un ordre n'a pas abouti normalement. Voir les lignes colorees ci-dessus.";
      for (const { cas, input } of MATRICE) {
        const texte = lignes(renderDailyReport(input).html);
        const retires = { alerte: 0, proche: 0, marque: 0, attention: 0 };
        const attendu = texte.flatMap((ligne) => {
          if (ligne === ATTENTION) {
            retires.attention++;
            return [];
          }
          if (ligne.startsWith('ALERTE — ')) {
            retires.alerte++;
            return [ligne.slice('ALERTE — '.length)];
          }
          if (/^Bande de (cash \(A\)|ratio \(B\)) \| .* \| .* \| .* — proche$/.test(ligne)) {
            retires.proche++;
            return [ligne.slice(0, -' — proche'.length)];
          }
          if (/^(BTC|ETH|USDC) \| [\d.]+ \| [\d.]+ % \| [\d.]+ % \| [+-][\d.]+ % !$/.test(ligne)) {
            retires.marque++;
            return [ligne.slice(0, -' !'.length)];
          }
          return [ligne];
        });
        expect(sansMotsAjoutes(texte), cas).toEqual(attendu);
        expect(retires, cas).toEqual({ alerte: 0, proche: 0, marque: 0, attention: 0, ...MOTS_PAR_CAS[cas] });
      }
    });
  });
});

// --- S1, S3, S5 : la couleur dit le signe, le verdict et le debut de chaque section ---

const VERT = 'color:#1e7a46;font-weight:700';
const ROUGE = 'color:#b3261e;font-weight:700';
const GRIS = 'color:#5a6472';
const AMBRE = 'background:#fff4db;color:#4d3500;font-weight:700';
const PASTILLE_OK = 'background:#e3f3e9;color:#14532d;font-weight:700;padding:1px 6px;border-radius:3px';
const PASTILLE_KO = 'background:#fdecec;color:#8a1c12;font-weight:700;padding:1px 6px;border-radius:3px';
const CELLULE = 'padding:4px 6px;border-bottom:1px solid #eceef1;text-align:left;vertical-align:top';

const regex = (texte: string): string => texte.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Le `style` de chaque element dont tout le contenu est ce texte : `<td style="…">+4.17 %</td>` ou `<span style="…">+4.17 %</span>`. */
const stylesDe = (html: string, texte: string): readonly string[] =>
  [...html.matchAll(new RegExp(`<(\\w+) style="([^"]*)">${regex(texte)}</\\1>`, 'g'))].map((m) => m[2] ?? '');

/** Le `style` du <span> qui est tout le contenu d'une cellule, et seulement celui-la : un nombre signe d'un tableau. */
const spanDe = (html: string, texte: string): readonly string[] =>
  [...html.matchAll(new RegExp(`<td [^>]*><span style="([^"]*)">${regex(texte)}</span></td>`, 'g'))].map((m) => m[1] ?? '');

/** Le style de chaque cellule `<td>` dont le texte est exactement celui-ci. */
const celluleDe = (html: string, texte: string): readonly string[] =>
  [...html.matchAll(new RegExp(`<td style="([^"]*)"[^>]*>${regex(texte)}</td>`, 'g'))].map((m) => m[1] ?? '');

/** Le style d'une cellule se termine par la declaration ajoutee : la derniere gagne. */
const finit = (styles: readonly string[], fin: string): readonly boolean[] => styles.map((style) => style.endsWith(`;${fin}`));

describe('S1 — le signe d’un P&L se lit sur sa couleur, jugee sur le chiffre imprime', () => {
  it('positif : vert gras, dans un span ; l’en-tete porte ses trois chiffres en 20 px', () => {
    const html = renderDailyReport(INPUT).html;
    expect(spanDe(html, '+4.17 %')).toEqual([VERT]);
    expect(spanDe(html, '+25.00 %')).toContain(VERT);
    expect(finit(stylesDe(html, '100000.00 USDC'), 'font-size:20px;font-weight:700')).toEqual([true]);
    expect(finit(celluleDe(html, `<span style="${VERT}">+4.17 %</span>`), 'font-size:20px')).toEqual([true]);
  });

  it('negatif : rouge gras, signe imprime', () => {
    const html = renderDailyReport(avecIndices('0.90', '0.95')).html;
    expect(spanDe(html, '-5.26 %')).toEqual([ROUGE]);
    expect(spanDe(html, '-10.00 %')).toContain(ROUGE);
  });

  it('nul : gris, ni vert ni rouge, pas de gras', () => {
    const html = renderDailyReport(avecIndices('1', '1')).html;
    /* L'en-tete (jour, cumul) et la ligne Portefeuille de la comparaison. */
    expect(spanDe(html, '+0.00 %')).toEqual([GRIS, GRIS, GRIS]);
  });

  it('nul apres arrondi : 1.0000499 s’imprime « +0.00 % » et reste gris, dans les deux sens', () => {
    const haut = renderDailyReport(avecIndices('1.0000499', '1')).html;
    expect(lignes(haut)).toContain('100000.00 USDC | +0.00 % | +0.00 %');
    expect(spanDe(haut, '+0.00 %')).toEqual([GRIS, GRIS, GRIS]);
    const bas = renderDailyReport(avecIndices('0.9999501', '1')).html;
    expect(lignes(bas)).toContain('100000.00 USDC | -0.00 % | -0.00 %');
    expect(spanDe(bas, '-0.00 %')).toEqual([GRIS, GRIS, GRIS]);
    /* D'un cheveu de plus, le chiffre imprime n'est plus nul : il prend sa couleur. */
    const juste = renderDailyReport(avecIndices('1.000050', '1')).html;
    expect(spanDe(juste, '+0.01 %')).toEqual([VERT, VERT, VERT]);
  });

  it('« indisponible » est gris, jamais vert ni rouge', () => {
    const html = renderDailyReport({ run: RUN, params: DEFAULT_REBALANCE_PARAMS, movements: SANS_MOUVEMENT }).html;
    expect(spanDe(html, 'indisponible')).toContain(GRIS);
    const sans = renderDailyReport(
      avecRun({ benchmarks: { [PORTFOLIO_KEYS.index]: dec('1.25') }, drawdown: { status: 'UNAVAILABLE', code: 'X', reason: 'aucune photo anterieure' } }),
    ).html;
    expect(spanDe(sans, 'indisponible').length).toBeGreaterThanOrEqual(8);
    for (const style of spanDe(sans, 'indisponible')) expect(style).toBe(GRIS);
    expect(sans).not.toMatch(/<span style="color:#(1e7a46|b3261e);font-weight:700">indisponible/);
  });

  it('le sujet est inchange, octet pour octet, au prefixe emoji pres', () => {
    expect(renderDailyReport(INPUT).subject).toBe('✅ Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — aucun declenchement');
    expect(renderDailyReport(avecIndices('0.90', '0.95')).subject).toBe(
      '✅ Ubac 2026-09-13 — 100000.00 USDC — jour -5.26 % · cumul -10.00 % — aucun declenchement',
    );
    expect(renderDailyReport(avecIndices('1.0000499', '1')).subject).toBe(
      '✅ Ubac 2026-09-13 — 100000.00 USDC — jour +0.00 % · cumul +0.00 % — aucun declenchement',
    );
    expect(renderDailyReport({ run: RUN, params: DEFAULT_REBALANCE_PARAMS, movements: SANS_MOUVEMENT }).subject).toContain('jour n/d · cumul +25.00 %');
  });

  it('la comparaison colore le TWR et le max drawdown des holds, pas le Sharpe ; le recul actuel a sa couleur', () => {
    const html = renderDailyReport(INPUT).html;
    expect(spanDe(html, '+41.23 %')).toEqual([VERT]);
    expect(spanDe(html, '+30.10 %')).toEqual([VERT]);
    expect(spanDe(html, '-27.18 %')).toEqual([ROUGE]);
    expect(spanDe(html, '-31.41 %')).toEqual([ROUGE]);
    /* Le Sharpe n'est ni un gain ni une perte : une cellule nue, sans span. */
    expect(html).toMatch(/<td style="[^"]*">1\.41<\/td>/);
    expect(html).not.toMatch(/<span[^>]*>1\.4[01]</);
    expect(stylesDe(html, '-3.85 %')).toEqual([ROUGE]);
  });

  it('un recul nul est gris, un recul indisponible aussi', () => {
    expect(stylesDe(renderDailyReport(avecRun({ drawdown: { status: 'COMPUTED', drawdown: dec('0') } })).html, '+0.00 %')).toContain(GRIS);
    const sans = renderDailyReport(avecRun({ drawdown: { status: 'UNAVAILABLE', code: 'X', reason: 'aucune photo anterieure' } })).html;
    expect(sans).toContain('Recul actuel depuis le plus haut : <span style="color:#5a6472">indisponible</span>.');
  });

  it('la ligne Portefeuille est en gras sur fond clair, les holds non ; les ombres disent leur absence en gris', () => {
    const html = renderDailyReport(INPUT).html;
    const portefeuille = celluleDe(html, 'Portefeuille');
    expect(finit(portefeuille, 'background:#f3f5f8;color:#16191d;font-weight:700')).toEqual([true]);
    expect(html).toContain(`<td style="${portefeuille[0] ?? ''}"><span style="${VERT}">+25.00 %</span></td>`);
    expect(html).toContain(`<td style="${portefeuille[0] ?? ''}"><span style="${GRIS}">indisponible</span></td>`);
    expect(celluleDe(html, 'Hold BTC')[0]).not.toContain('font-weight:700');
    expect(celluleDe(html, 'Ladder (ombre)')[0]).not.toContain('color:#5a6472');
    const sansCourbe = "sans courbe en phase 1 : aucune strategie n'execute, son portefeuille simule serait le portefeuille reel";
    expect(html.match(new RegExp(`<td style="[^"]*;${regex(GRIS)}" colspan="3">${regex(sansCourbe)}</td>`, 'g'))).toHaveLength(2);
  });

  it('la premiere case de l’en-tete de la comparaison est vide et ne pose aucun fond', () => {
    const html = renderDailyReport(INPUT).html;
    const entetes = [...html.matchAll(/<td style="([^"]*)"><\/td>/g)].map((m) => m[1] ?? '').filter((style) => style.includes('font-weight:600'));
    expect(entetes).toHaveLength(1);
    expect(entetes[0]).not.toContain('background');
    expect(defauts(html)).toEqual([]);
  });
});

describe('S3 — le verdict de risque se lit sans le motif', () => {
  const html = renderDailyReport(INPUT).html;
  const declenchee = renderDailyReport(avecRun({ ...poidsDe('0.3624', '0.28', '0.3576'), outcomes: AVEC_DECLENCHEMENT(ACCEPTE) })).html;
  const refusee = renderDailyReport(avecRun({ ...poidsDe('0.3624', '0.28', '0.3576'), outcomes: AVEC_DECLENCHEMENT(REJET_SANITY) })).html;

  it('ACCEPTED : pastille verte, gras, texte inchange', () => {
    expect(stylesDe(html, 'ACCEPTED')).toEqual([PASTILLE_OK, PASTILLE_OK, PASTILLE_OK, PASTILLE_OK]);
    expect(lignes(html)).toContain('rebalance | NONE | 0 jambe(s) | ACCEPTED | poids USDC dans la bande : aucun reequilibrage');
  });

  it('REJECTED:codes : pastille rouge, gras, texte inchange ; l’ombre acceptee garde la verte', () => {
    expect(stylesDe(refusee, 'REJECTED:PRICE_SANITY')).toEqual([PASTILLE_KO]);
    expect(stylesDe(refusee, 'ACCEPTED')).toEqual([PASTILLE_OK, PASTILLE_OK, PASTILLE_OK]);
    expect(lignes(refusee)).toContain(
      'rebalance | CASH_BAND | 2 jambe(s) | REJECTED:PRICE_SANITY | poids USDC au-dessus de la borne haute : retour a la cible',
    );
  });

  it('trigger NONE gris, un autre trigger en gras ; jambes et motif gris quand rien n’est decide', () => {
    /* Les quatre lignes de la decision ; la cinquieme « NONE » est le terme du lexique. */
    expect(finit(celluleDe(html, 'NONE').slice(0, 4), GRIS)).toEqual([true, true, true, true]);
    expect(finit(celluleDe(declenchee, 'CASH_BAND').slice(0, 1), 'font-weight:700')).toEqual([true]);
    /* Production sans decision : la ligne est grise, sauf le nom de la strategie et la pastille. */
    expect(finit(celluleDe(html, '0 jambe(s)'), GRIS)).toEqual([true, true, true, true]);
    expect(finit(celluleDe(html, 'poids USDC dans la bande : aucun reequilibrage'), GRIS)).toEqual([true]);
    expect(celluleDe(html, 'rebalance')[0]).not.toContain('color:#5a6472');
  });

  it('une decision de production garde sa couleur normale pour ses jambes et son motif', () => {
    expect(celluleDe(declenchee, '2 jambe(s)')[0]).not.toContain('color:#5a6472');
    expect(celluleDe(declenchee, 'poids USDC au-dessus de la borne haute : retour a la cible')[0]).not.toContain('color:#5a6472');
  });

  it('une ligne d’ombre est grise de bout en bout, meme declenchee, sauf sa pastille', () => {
    for (const nom of ['rebalance_ab (ombre)', 'ladder (ombre)', 'dca (ombre)']) {
      expect(finit(celluleDe(html, nom), GRIS), nom).toEqual([true]);
    }
    /* L'ombre du ratio declenche aussi CASH_BAND dans `declenchee` : grise, pas en gras. */
    const ombre = celluleDe(declenchee, 'CASH_BAND')[1] ?? '';
    expect(ombre).toMatch(/;color:#5a6472$/);
    expect(ombre).not.toContain('font-weight:700');
    expect(finit(celluleDe(declenchee, '2 jambe(s)').slice(1), GRIS)).toEqual([true]);
    /* La cellule Risque d'une ombre n'est pas grise : la pastille garde son fond et son texte. */
    expect(html).toMatch(
      new RegExp(`<td style="[^"]*"><span style="${regex(PASTILLE_OK)}">ACCEPTED</span></td><td style="[^"]*;color:#5a6472">ratio dans la bande`),
    );
  });
});

describe('S5 — le debut de chaque section se retrouve, et l’ecart d’allocation de 5 points se voit', () => {
  const allocation = (input: DailyReportInput): readonly string[] =>
    lignes(renderDailyReport(input).html).filter((ligne) => /^(BTC|ETH|USDC) \| [\d.]+ \| /.test(ligne));

  it('4.99 points : neutre, aucune marque', () => {
    const input = avecRun(poidsDe('0.3601', '0.29', '0.3499'));
    expect(allocation(input)).toEqual([
      'BTC | 0.50000000 | 36.01 % | 40.00 % | -3.99 %',
      'ETH | 8.00000000 | 29.00 % | 30.00 % | -1.00 %',
      'USDC | 31000.00000000 | 34.99 % | 30.00 % | +4.99 %',
    ]);
    expect(renderDailyReport(input).html).not.toContain('background:#fff4db');
  });

  it('5.00 et -5.00 points : ambre gras et « !»', () => {
    const html = renderDailyReport(avecRun(poidsDe('0.35', '0.35', '0.30'))).html;
    expect(allocation(avecRun(poidsDe('0.35', '0.35', '0.30')))).toEqual([
      'BTC | 0.50000000 | 35.00 % | 40.00 % | -5.00 % !',
      'ETH | 8.00000000 | 35.00 % | 30.00 % | +5.00 % !',
      'USDC | 31000.00000000 | 30.00 % | 30.00 % | +0.00 %',
    ]);
    expect(finit(celluleDe(html, '-5.00 % !'), AMBRE)).toEqual([true]);
    expect(finit(celluleDe(html, '+5.00 % !'), AMBRE)).toEqual([true]);
    expect(celluleDe(html, '+0.00 %')[0]).not.toContain('background');
    /* Seul l'ecart est colore : le poids reste une cellule nue. */
    expect(celluleDe(html, '35.00 %')).toEqual([`${CELLULE};color:#16191d`, `${CELLULE};color:#16191d`]);
  });

  it('le seuil se juge sur le chiffre imprime : 4.9949 s’imprime 4.99 et reste neutre, 4.995 s’imprime 5.00 et passe a l’ambre', () => {
    const sous = avecRun(poidsDe('0.4', '0.250051', '0.349949'));
    expect(allocation(sous)).toContain('USDC | 31000.00000000 | 34.99 % | 30.00 % | +4.99 %');
    expect(renderDailyReport(sous).html).not.toContain('background:#fff4db');
    const sur = avecRun(poidsDe('0.4', '0.25005', '0.34995'));
    expect(allocation(sur)).toContain('USDC | 31000.00000000 | 35.00 % | 30.00 % | +5.00 % !');
    expect(finit(celluleDe(renderDailyReport(sur).html, '+5.00 % !'), AMBRE)).toEqual([true]);
  });

  it('chaque titre de section porte une barre gauche, un fond et sa couleur ; le corps ne pose aucun fond', () => {
    const html = renderDailyReport({ ...INPUT, run: { ...RUN, benchmarkGaps: [{ key: 'k', code: 'C', reason: 'r' }] } }).html;
    const titres = [...html.matchAll(/<h2 style="([^"]*)">([^<]*)<\/h2>/g)];
    expect(titres.map((m) => m[2])).toContain('Metriques indisponibles');
    expect(titres).toHaveLength(9);
    for (const [, style] of titres) {
      expect(style).toBe('font-size:15px;margin:18px 0 6px;padding:4px 8px;border-left:4px solid #2c6aa0;background:#eef1f5;color:#16191d');
    }
    expect(html).toContain('<h1 style="font-size:17px;margin:0 0 4px;color:#16191d">');
    expect(html.slice(0, html.indexOf('>'))).not.toContain('background');
  });

  it('les en-tetes de tableau sont gris sur fond clair, celui de « Metriques indisponibles » est ambre', () => {
    const html = renderDailyReport({ ...INPUT, run: { ...RUN, benchmarkGaps: [{ key: 'k', code: 'C', reason: 'r' }] } }).html;
    const gris = `${CELLULE};font-weight:600;color:#5a6472;background:#f3f5f8`;
    const ambre = `${CELLULE};font-weight:600;color:#4d3500;background:#fff4db`;
    expect(celluleDe(html, 'Strategie')).toEqual([gris]);
    expect(celluleDe(html, 'Cle')).toEqual([ambre]);
    expect(celluleDe(html, 'Code')).toEqual([ambre]);
    /* « Motif » est aussi l'en-tete de la decision : grise la-bas, ambre ici. */
    expect(celluleDe(html, 'Motif')).toEqual([gris, ambre]);
    /* Les libelles de l'en-tete chiffre sont en 13 px. */
    expect(finit(celluleDe(html, 'P&L jour (TWR)'), 'font-size:13px')).toEqual([true]);
    expect(finit(celluleDe(html, 'Valeur totale'), 'font-size:13px')).toEqual([true]);
    /* Sans metrique indisponible, aucun en-tete ambre. */
    expect(renderDailyReport(INPUT).html).not.toContain('background:#fff4db');
  });

  it('une cellule de donnees pose sa couleur d’encre', () => {
    expect(celluleDe(renderDailyReport(INPUT).html, 'BTC')).toEqual([`${CELLULE};color:#16191d`]);
  });
});

// --- S2, S4 : la couleur dit l'alerte, les ordres anormaux et la bande proche ---

const ANORMAL = 'background:#fdecec;color:#8a1c12;font-weight:700';
const NUL = 'color:#6b7482';
const ATTENTION_PHRASE = "Attention : au moins un ordre n'a pas abouti normalement. Voir les lignes colorees ci-dessus.";

describe('S2 — l’alerte de drawdown s’ouvre sur « ALERTE — » et garde sa boite rouge', () => {
  const reason = 'ALERTE_DRAWDOWN : recul a -26.12 %';
  const alerteDd = (motif: string): string =>
    renderDailyReport(avecRun({ drawdownAlert: { status: 'ACTIVE', drawdown: dec('-0.2612'), tier: dec('-0.25'), reason: motif } })).html;

  it('le mot est en gras en tete de la boite, le motif du run suit tel quel', () => {
    const html = alerteDd(reason);
    expect(html).toContain(
      `<div style="background:#fdecec;color:#5c1410;border-left:3px solid #c0392b;padding:8px;margin:10px 0"><strong>ALERTE — </strong>${reason}</div>`,
    );
    expect(lignes(html)).toContain(`ALERTE — ${reason}`);
  });

  it('sans alerte de drawdown, ni boite ni mot', () => {
    const calme = renderDailyReport(INPUT).html;
    expect(calme).not.toContain('ALERTE');
    expect(calme).not.toContain('#c0392b');
  });

  it('le motif reste echappe', () => {
    expect(alerteDd('<b>x</b>')).toContain('<strong>ALERTE — </strong>&lt;b&gt;x&lt;/b&gt;</div>');
  });
});

describe('S4 — la distance a la borne : proche en ambre, sur la borne en ambre, franchie en rouge', () => {
  const page = (usdc: string): string => renderDailyReport(avecRun(poidsDe('0.4', '0.3', usdc))).html;
  const bande = (usdc: string): string => lignes(page(usdc)).find((ligne) => ligne.startsWith('Bande de cash'))!;

  it('2.00 pt : neutre, sans mot ; 1.99 pt : ambre gras et « — proche »', () => {
    expect(bande('0.31')).toBe('Bande de cash (A) | USDC 31.00 % | [27.00 %, 33.00 %] | 2.00 pt de la borne haute');
    expect(celluleDe(page('0.31'), '2.00 pt de la borne haute')).toEqual([`${CELLULE};color:#16191d`]);
    expect(bande('0.3101')).toBe('Bande de cash (A) | USDC 31.01 % | [27.00 %, 33.00 %] | 1.99 pt de la borne haute — proche');
    expect(finit(celluleDe(page('0.3101'), '1.99 pt de la borne haute — proche'), AMBRE)).toEqual([true]);
  });

  it('le seuil se juge sur la marge imprimee : 1.995 s’imprime 2.00 et reste neutre, 1.994 s’imprime 1.99 et devient proche', () => {
    expect(bande('0.31005')).toMatch(/ \| 2\.00 pt de la borne haute$/);
    expect(bande('0.31006')).toMatch(/ \| 1\.99 pt de la borne haute — proche$/);
  });

  it('la borne basse se juge pareil', () => {
    expect(bande('0.29')).toMatch(/ \| 2\.00 pt de la borne basse$/);
    expect(bande('0.2901')).toMatch(/ \| 2\.01 pt de la borne basse$/);
    expect(bande('0.2899')).toMatch(/ \| 1\.99 pt de la borne basse — proche$/);
    expect(bande('0.2799')).toMatch(/ \| 0\.99 pt de la borne basse — proche$/);
  });

  it('exactement sur la borne : ambre gras, et le texte n’ajoute rien', () => {
    const texte = 'sur la borne haute — la bande est fermee, le moindre pas au-dela declenche';
    expect(bande('0.33')).toBe(`Bande de cash (A) | USDC 33.00 % | [27.00 %, 33.00 %] | ${texte}`);
    expect(finit(celluleDe(page('0.33'), texte), AMBRE)).toEqual([true]);
  });

  it('franchie : rouge gras, texte inchange', () => {
    expect(bande('0.35')).toMatch(/ \| franchie — 2\.00 pt au-dela de la borne haute$/);
    expect(finit(celluleDe(page('0.35'), 'franchie — 2.00 pt au-dela de la borne haute'), ANORMAL)).toEqual([true]);
  });

  it('indisponible : gris, sans fond', () => {
    const [style] = celluleDe(
      page('NaN'),
      'indisponible — valeur NaN contre bande [0.27, 0.33] : une distance demande trois nombres finis.',
    );
    expect(style?.endsWith(`;${GRIS}`)).toBe(true);
    expect(style).not.toContain('background');
  });

  /* Bornes de ratio rondes : des cibles 0.3 / 0.3 donnent un ratio cible de 1 et la bande [0.7000, 1.3000]. */
  const RONDE: RebalanceParams = {
    ...DEFAULT_REBALANCE_PARAMS,
    ratioBandEnabled: true,
    targets: { BTC: poids('0.3'), ETH: poids('0.3'), USDC: poids('0.4') },
  };
  const pageRatio = (btc: string): string => renderDailyReport({ ...avecRun(poidsDe(btc, '0.25', '0.4')), params: RONDE }).html;
  const ratioDe = (btc: string): string => lignes(pageRatio(btc)).find((ligne) => ligne.startsWith('Bande de ratio'))!;

  it('ratio 0.1000 : neutre ; 0.0999 : ambre gras et « — proche »', () => {
    expect(ratioDe('0.3')).toBe('Bande de ratio (B) | BTC/ETH 1.2000 | [0.7000, 1.3000] | 0.1000 de la borne haute');
    expect(celluleDe(pageRatio('0.3'), '0.1000 de la borne haute')).toEqual([`${CELLULE};color:#16191d`]);
    expect(ratioDe('0.30003')).toBe('Bande de ratio (B) | BTC/ETH 1.2001 | [0.7000, 1.3000] | 0.0999 de la borne haute — proche');
    expect(finit(celluleDe(pageRatio('0.30003'), '0.0999 de la borne haute — proche'), AMBRE)).toEqual([true]);
  });

  it('le ratio se juge aussi sur la marge imprimee : 0.10004 s’imprime 0.1000 et reste neutre', () => {
    expect(ratioDe('0.29999')).toBe('Bande de ratio (B) | BTC/ETH 1.2000 | [0.7000, 1.3000] | 0.1000 de la borne haute');
  });

  it('le ratio sur sa borne est ambre sans suffixe, franchi il est rouge', () => {
    const sur = 'sur la borne haute — la bande est fermee, le moindre pas au-dela declenche';
    expect(ratioDe('0.325')).toMatch(/ \| sur la borne haute — la bande est fermee, le moindre pas au-dela declenche$/);
    expect(finit(celluleDe(pageRatio('0.325'), sur), AMBRE)).toEqual([true]);
    expect(ratioDe('0.4')).toMatch(/ \| franchie — 0\.3000 au-dela de la borne haute$/);
    expect(finit(celluleDe(pageRatio('0.4'), 'franchie — 0.3000 au-dela de la borne haute'), ANORMAL)).toEqual([true]);
  });
});

describe('S4 — les ordres : zero en gris, a surveiller en ambre, anormal en rouge, et l’encadre ATTENTION', () => {
  const html = (input: DailyReportInput): string => renderDailyReport(input).html;
  /** Le style de la case qui suit le libelle dans le tableau des comptes, le premier du rapport. */
  const compte = (page: string, libelle: string): string | undefined =>
    new RegExp(`<td style="[^"]*">${regex(libelle)}</td><td style="([^"]*)">`).exec(page)?.[1];
  const attention = (input: DailyReportInput): boolean => lignes(html(input)).includes(ATTENTION_PHRASE);

  it('les six etats : chaque compte non nul prend la couleur de son etat, les autres restent neutres', () => {
    const page = html(avecRun({ executions: [EXECUTION] }));
    for (const libelle of ['Place', 'Execute', 'Partiel', 'Frais reels']) {
      expect(compte(page, libelle), libelle).toBe(`${CELLULE};color:#16191d`);
    }
    for (const libelle of ['Non execute', 'Rejete (post-only)']) expect(finit([compte(page, libelle) ?? ''], AMBRE), libelle).toEqual([true]);
    for (const libelle of ['Statut non lu', 'Rejete (autre motif)']) expect(finit([compte(page, libelle) ?? ''], ANORMAL), libelle).toEqual([true]);
  });

  it('un compte nul est gris, quel que soit son etat ; les frais nuls aussi', () => {
    const page = html(avecRun({ executions: [{ strategy: 'rebalance', ordres: [], rejets: [] }] }));
    for (const libelle of ['Place', 'Execute', 'Partiel', 'Non execute', 'Statut non lu', 'Rejete (post-only)', 'Rejete (autre motif)', 'Frais reels']) {
      expect(finit([compte(page, libelle) ?? ''], NUL), libelle).toEqual([true]);
    }
    expect(lignes(page)).toContain('Frais reels | 0.00 USDC');
    expect(page).not.toContain('background:#fff4db');
    expect(page).not.toContain('background:#fdecec');
  });

  it('la couleur est sur la case, jamais dans un span, et le libelle reste nu', () => {
    const page = html(avecRun({ executions: [EXECUTION] }));
    expect(page).toMatch(/>Statut non lu<\/td><td[^>]*>1</);
    expect(page).toMatch(/>Rejete \(autre motif\)<\/td><td[^>]*>1</);
    expect(celluleDe(page, 'Statut non lu')[0]).toBe(`${CELLULE};color:#16191d`);
    expect(celluleDe(page, 'Rejete (post-only)')[0]).toBe(`${CELLULE};color:#16191d`);
  });

  it('le detail colore l’etat, et lui seul : ambre pour non execute et post-only, rouge pour les deux autres', () => {
    const page = html(avecRun({ executions: [EXECUTION] }));
    /* Le libelle du tableau des comptes d'abord, nu ; l'etat du detail ensuite, colore. */
    expect(finit(celluleDe(page, 'Non execute'), AMBRE)).toEqual([false, true]);
    expect(finit(celluleDe(page, 'Rejete (post-only)'), AMBRE)).toEqual([false, true]);
    expect(finit(celluleDe(page, 'Statut non lu'), ANORMAL)).toEqual([false, true]);
    expect(finit(celluleDe(page, 'Rejete (autre motif)'), ANORMAL)).toEqual([false, true]);
    for (const libelle of ['Execute', 'Partiel (0.05000000)']) {
      expect(celluleDe(page, libelle).every((style) => !style.includes('background')), libelle).toBe(true);
    }
  });

  it('l’encadre ATTENTION : ambre, barre #c98a00, apres le detail et avant la note', () => {
    const page = html(avecRun({ executions: [EXECUTION] }));
    const boite =
      '<div style="background:#fff4db;color:#4d3500;border-left:3px solid #c98a00;padding:8px;margin:10px 0">' +
      "<strong>Attention : au moins un ordre n'a pas abouti normalement.</strong> Voir les lignes colorees ci-dessus.</div>";
    expect(page).toContain(boite);
    expect(page.indexOf('INSUFFICIENT_FUND')).toBeLessThan(page.indexOf(boite));
    expect(page.indexOf(boite)).toBeLessThan(page.indexOf('Etat lu juste apres le placement'));
  });

  it('present pour un statut non lu seul, et pour un refus d’un autre motif seul', () => {
    expect(attention(execution(etat('NON_LU')))).toBe(true);
    expect(attention(execution([], EXECUTION.rejets.filter((r) => !r.postOnly)))).toBe(true);
  });

  it('absent pour un non execute seul, un refus post-only seul, des ordres executes, et sans aucun ordre', () => {
    expect(attention(execution(etat('NON_EXECUTE')))).toBe(false);
    expect(attention(execution([], EXECUTION.rejets.filter((r) => r.postOnly)))).toBe(false);
    expect(attention(execution([...etat('EXECUTE'), ...etat('PARTIEL')]))).toBe(false);
    expect(attention(execution([]))).toBe(false);
    expect(attention(INPUT)).toBe(false);
  });

  it('absent quand les mouvements sont illisibles, et il ne se dit qu’une fois', () => {
    expect(attention({ ...INPUT, movements: { status: 'UNREADABLE', reason: 'connexion refusee' } })).toBe(false);
    const phrases = lignes(html(avecRun({ executions: [EXECUTION, EXECUTION] }))).filter((ligne) => ligne === ATTENTION_PHRASE);
    expect(phrases).toHaveLength(1);
  });
});

describe('E — le graphe pose sa couleur par le signe, et sa hauteur reste lue', () => {
  const barres = (html: string): readonly string[] =>
    [...html.matchAll(/<div style="height:(\d+)px;background:(#[0-9a-f]{6})"><\/div>/g)].map((m) => `${m[1] ?? ''}|${m[2] ?? ''}`);

  it('une serie positive : vert #1e7a46 partout', () => {
    const rendu = barres(renderDailyReport(INPUT).html);
    expect(rendu).toHaveLength(5);
    for (const barre of rendu) expect(barre).toMatch(/^[1-9]\d?\|#1e7a46$/);
  });

  it('une serie qui passe sous zero : rouge #b3261e sous zero, vert au-dessus', () => {
    const serie = [point('2026-09-09', '1.05'), point('2026-09-10', '0.98'), point('2026-09-11', '0.95'), point('2026-09-12', '1.01')];
    const html = renderDailyReport({ ...INPUT, series: serie }).html;
    const rendu = barres(html);
    expect(rendu.map((barre) => barre.split('|')[1])).toEqual(['#1e7a46', '#b3261e', '#b3261e', '#1e7a46', '#1e7a46']);
    for (const barre of rendu) expect(barre).toMatch(/^[1-9]\d?\|/);
    expect(html).not.toContain('#2f6f4f');
    expect(html).not.toContain('#c0392b');
  });
});

// --- L'emoji de gravite de l'objet (#118, epic #117) ------------------------

/**
 * La table situation -> emoji de `docs/rapport-quotidien.md`, rejouee ligne a
 * ligne. Les valeurs attendues viennent de la table, pas de la sortie du rendu.
 * Les emoji sont ecrits en echappements : le source reste lisible, et `⚠️` ne
 * perd pas son selecteur de variante dans un editeur.
 */
const E_ALERTE = '\u{1F6A8}';
const E_AMBRE = '\u26A0\uFE0F';
const E_SYNC = '\u{1F504}';
const E_OK = '\u2705';

const DD_ACTIF = { status: 'ACTIVE', drawdown: dec('-0.2612'), tier: dec('-0.25'), reason: 'ALERTE_DRAWDOWN' } as const;
const SEGMENT_DD = 'ALERTE DRAWDOWN (recul -26.12 %)';
const SYNC_EXPLIQUEE = { status: 'RESYNCHRONIZED', explainedByFlows: true, reason: 'ETAT_RESYNCHRONISE' } as const;
const SYNC_INEXPLIQUEE = { status: 'RESYNCHRONIZED', explainedByFlows: false, reason: 'ETAT_RESYNCHRONISE' } as const;

const jambe = { asset: 'BTC', quote: 'USDC', side: 'BUY', amount: dec('4000') as UsdcAmount, limitPrice: PRICES.BTC } as const;
const DECLENCHE: ReportOutcome = {
  ...OUTCOMES[0]!,
  intent: { ...intent('rebalance', 'poids USDC sous la borne basse : retour a la cible'), trigger: 'CASH_BAND', legs: [jambe] },
};
const PROD_DECLENCHE = [DECLENCHE, ...OUTCOMES.slice(1)];
const rejetPar = (...codes: RejectionCode[]): Verdict => ({
  status: 'REJECTED',
  rejections: codes.map((code) => ({ code, reason: `motif ${code}` })),
});
/** Les quatre lignes, la production de `base` ayant ce verdict. */
const avecVerdict = (base: ReportOutcome, verdict: Verdict): readonly ReportOutcome[] => [{ ...base, verdict }, ...OUTCOMES.slice(1)];
const ordresDe = (...etats: ReportExecution['ordres'][number]['etat'][]): ReportExecution => ({
  strategy: 'rebalance',
  ordres: etats.map((etat, i) => ({
    order: ordrePlace(`o${String(i)}`, 'BUY'),
    etat,
    filled: dec('0'),
    fees: etat === 'NON_LU' ? null : dec('0'),
  })),
  rejets: [],
});
const rejetsDe = (...postOnly: boolean[]): ReportExecution => ({
  strategy: 'rebalance',
  ordres: [],
  rejets: postOnly.map((p, i) => ({
    order: ordrePlace(`r${String(i)}`, 'BUY'),
    reason: p ? 'POST_ONLY' : 'INSUFFICIENT_FUND',
    postOnly: p,
  })),
});
const EN_VOL: ReportOutcome = {
  ...OUTCOMES[0]!,
  intent: { ...OUTCOMES[0]!.intent, reason: `${ORDRES_EN_VOL_MARKER} : 2 ordre(s) d'un run precedent encore ouvert(s)` },
};
const objetDe = (patch: Partial<CompletedRun>): string => renderDailyReport(avecRun(patch)).subject;
const AUCUN = 'aucun declenchement';
const UNE_JAMBE = 'CASH_BAND, 1 jambe(s)';
const POUR_SYNC = 'etat resynchronise par un apport, aucun ordre';

/** [cas, patch du run, emoji, segment de decision attendu, apres l'eventuelle alerte]. */
const SCENARIOS: readonly (readonly [string, Partial<CompletedRun>, string, string])[] = [
  ['1 drawdown actif', { drawdownAlert: DD_ACTIF }, E_ALERTE, `${SEGMENT_DD} — ${AUCUN}`],
  ['2 REBALANCE_TOO_LARGE', { outcomes: avecVerdict(DECLENCHE, rejetPar('REBALANCE_TOO_LARGE')) }, E_ALERTE, 'REJETE REBALANCE_TOO_LARGE'],
  ['3 resync non expliquee', { resync: SYNC_INEXPLIQUEE }, E_ALERTE, 'ETAT RESYNCHRONISE, ECART NON EXPLIQUE'],
  ['4 rejet MIN_CASH', { outcomes: avecVerdict(DECLENCHE, rejetPar('MIN_CASH')) }, E_AMBRE, 'REJETE MIN_CASH'],
  ['4 rejet MAX_EXPOSURE', { outcomes: avecVerdict(DECLENCHE, rejetPar('MAX_EXPOSURE')) }, E_AMBRE, 'REJETE MAX_EXPOSURE'],
  ['4 rejet PRICE_SANITY', { outcomes: avecVerdict(DECLENCHE, rejetPar('PRICE_SANITY')) }, E_AMBRE, 'REJETE PRICE_SANITY'],
  [
    '4 liveRecompute REFUSED, rejet PRICE_SANITY',
    { liveRecompute: { status: 'REFUSED', reason: 'RECALCUL_REFUSE' }, outcomes: avecVerdict(DECLENCHE, rejetPar('PRICE_SANITY')) },
    E_AMBRE,
    'REJETE PRICE_SANITY',
  ],
  ['4 trigger NONE et rejet MIN_CASH', { outcomes: avecVerdict(OUTCOMES[0]!, rejetPar('MIN_CASH')) }, E_AMBRE, 'REJETE MIN_CASH'],
  ['5 ordre refuse hors post-only', { outcomes: PROD_DECLENCHE, executions: [rejetsDe(false)] }, E_AMBRE, 'ORDRE REFUSE'],
  ['6 statut d ordre non lu', { outcomes: PROD_DECLENCHE, executions: [ordresDe('EXECUTE', 'NON_LU')] }, E_AMBRE, "STATUT D'ORDRE NON LU"],
  ['7 ordres en vol', { outcomes: [EN_VOL, ...OUTCOMES.slice(1)] }, E_AMBRE, 'ORDRES EN VOL, RIEN PLACE'],
  ['8 aucune production', { outcomes: OUTCOMES.slice(1) }, E_AMBRE, 'aucune strategie de production'],
  ['9 trigger, verdict accepte', { outcomes: PROD_DECLENCHE }, E_SYNC, UNE_JAMBE],
  ['9 tous les ordres refuses en post-only', { outcomes: PROD_DECLENCHE, executions: [rejetsDe(true, true)] }, E_SYNC, UNE_JAMBE],
  ['10 trigger NONE', {}, E_OK, AUCUN],
  ['11 resync expliquee', { resync: SYNC_EXPLIQUEE }, E_OK, POUR_SYNC],
];

describe('objet — l’emoji de gravite, une ligne par ligne de la table (#117, critere 1)', () => {
  it.each(SCENARIOS)('%s', (_cas, patch, emoji, segment) => {
    const subject = objetDe(patch);
    expect(subject.startsWith(`${emoji} Ubac `)).toBe(true);
    expect(subject.endsWith(` — ${segment}`)).toBe(true);
  });

  it('un rejet range ses codes dedoubles, par ordre alphabetique, contrairement a la pastille du corps', () => {
    const subject = objetDe({ outcomes: avecVerdict(DECLENCHE, rejetPar('MIN_CASH', 'COOLDOWN', 'MIN_CASH')) });
    expect(subject.endsWith(' — REJETE COOLDOWN,MIN_CASH')).toBe(true);
  });

  it('un code REBALANCE_TOO_LARGE parmi d’autres suffit a la ligne 2', () => {
    const subject = objetDe({ outcomes: avecVerdict(DECLENCHE, rejetPar('MIN_CASH', 'REBALANCE_TOO_LARGE')) });
    expect(subject.startsWith(`${E_ALERTE} Ubac `)).toBe(true);
    expect(subject.endsWith(' — REJETE MIN_CASH,REBALANCE_TOO_LARGE')).toBe(true);
  });

  /* Q1 : la priorite s'applique strictement, un declenchement accepte l'emporte sur une resynchronisation expliquee. */
  it('une resynchronisation expliquee avec un declenchement donne la synchro, et garde son segment', () => {
    const subject = objetDe({ resync: SYNC_EXPLIQUEE, outcomes: PROD_DECLENCHE });
    expect(subject.startsWith(`${E_SYNC} Ubac `)).toBe(true);
    expect(subject.endsWith(` — ${POUR_SYNC}`)).toBe(true);
  });

  it('l’alerte de drawdown ne remplace pas la decision d’un jour de declenchement', () => {
    const subject = objetDe({ drawdownAlert: DD_ACTIF, outcomes: PROD_DECLENCHE });
    expect(subject.endsWith(` — ${SEGMENT_DD} — ${UNE_JAMBE}`)).toBe(true);
  });

  it('⚠️ s’ecrit avec son selecteur de variante, U+26A0 U+FE0F', () => {
    expect(E_AMBRE).toBe('⚠️');
    expect([...E_AMBRE].map((c) => c.codePointAt(0))).toEqual([0x26a0, 0xfe0f]);
    expect(objetDe({ outcomes: OUTCOMES.slice(1) }).startsWith('⚠️ Ubac ')).toBe(true);
  });
});

describe('objet — le plus grave l’emporte (#117, critere 2)', () => {
  const NON_LU = { outcomes: PROD_DECLENCHE, executions: [ordresDe('NON_LU')] };
  const MIN_CASH = { outcomes: avecVerdict(OUTCOMES[0]!, rejetPar('MIN_CASH')) };

  it.each([
    ['alerte / ambre', { drawdownAlert: DD_ACTIF, ...NON_LU }, E_ALERTE],
    ['alerte / synchro', { drawdownAlert: DD_ACTIF, outcomes: PROD_DECLENCHE }, E_ALERTE],
    ['alerte / ok', { drawdownAlert: DD_ACTIF }, E_ALERTE],
    ['ambre / synchro', NON_LU, E_AMBRE],
    ['ambre / ok', MIN_CASH, E_AMBRE],
    ['synchro / ok', { resync: SYNC_EXPLIQUEE, outcomes: PROD_DECLENCHE }, E_SYNC],
  ] as const)('%s', (_paire, patch, emoji) => {
    expect(objetDe(patch).startsWith(`${emoji} Ubac `)).toBe(true);
  });

  it('un jour de drawdown avec un ordre anormal : l’alerte, puis la cause', () => {
    const subject = objetDe({ drawdownAlert: DD_ACTIF, outcomes: PROD_DECLENCHE, executions: [rejetsDe(false)] });
    expect(subject.startsWith(`${E_ALERTE} Ubac `)).toBe(true);
    expect(subject.endsWith(` — ${SEGMENT_DD} — ORDRE REFUSE`)).toBe(true);
  });

  /* H2, Q2 : plusieurs causes, un seul mot — celui de la ligne la plus haute de la table. */
  it('plusieurs causes le meme jour : un seul mot, celui de la ligne la plus haute', () => {
    const rejet = avecVerdict(DECLENCHE, rejetPar('MIN_CASH'));
    expect(objetDe({ outcomes: rejet, executions: [ordresDe('NON_LU')] }).endsWith(' — REJETE MIN_CASH')).toBe(true);
    const deuxAnomalies = { outcomes: PROD_DECLENCHE, executions: [rejetsDe(false), ordresDe('NON_LU')] };
    expect(objetDe(deuxAnomalies).endsWith(' — ORDRE REFUSE')).toBe(true);
    const tropGrand = avecVerdict(DECLENCHE, rejetPar('REBALANCE_TOO_LARGE'));
    expect(objetDe({ outcomes: tropGrand, resync: SYNC_INEXPLIQUEE }).endsWith(' — REJETE REBALANCE_TOO_LARGE')).toBe(true);
    expect(objetDe({ outcomes: rejet, resync: SYNC_INEXPLIQUEE }).endsWith(' — ETAT RESYNCHRONISE, ECART NON EXPLIQUE')).toBe(true);
  });

  describe('ce qui ne change pas l’emoji, un jour sans declenchement ou avec', () => {
    const OMBRE_REJETEE = OUTCOMES.map((o) => (o.isShadow ? { ...o, verdict: rejetPar('MIN_CASH') } : o));
    const CAS: readonly (readonly [string, Partial<CompletedRun>])[] = [
      ['ambre « Non execute »', { executions: [ordresDe('NON_EXECUTE')] }],
      ['refus post-only', { executions: [rejetsDe(true)] }],
      ['distance proche de la borne', { weights: { ...WEIGHTS, USDC: poids('0.3299') } }],
      ['distance franchie', { weights: { ...WEIGHTS, USDC: poids('0.36') } }],
      ['ecart d’allocation', { weights: { BTC: poids('0.60'), ETH: poids('0.10'), USDC: poids('0.30') } }],
      ['metriques indisponibles', { benchmarks: {}, drawdown: { status: 'UNAVAILABLE', code: 'X', reason: 'y' } }],
      ['ombre REJECTED', { outcomes: OMBRE_REJETEE }],
      ['ombre avec execution anormale', { executions: [{ ...rejetsDe(false), strategy: 'ladder' }, { ...ordresDe('NON_LU'), strategy: 'dca' }] }],
    ];
    it.each(CAS)('%s', (_cas, patch) => {
      expect(objetDe(patch).startsWith(`${E_OK} Ubac `)).toBe(true);
      expect(objetDe(patch).endsWith(` — ${AUCUN}`)).toBe(true);
      const base = patch.outcomes ?? OUTCOMES;
      const declenche = objetDe({ ...patch, outcomes: [DECLENCHE, ...base.slice(1)] });
      expect(declenche.startsWith(`${E_SYNC} Ubac `)).toBe(true);
    });
  });
});

describe('objet — un seul emoji, et rien de non ASCII hors la liste (#117, criteres 3 et 7)', () => {
  const OBJETS = SCENARIOS.map(([, patch]) => objetDe(patch));
  const AUTORISES = new Set([0x2014, 0x00b7, 0x1f6a8, 0x26a0, 0xfe0f, 0x1f504, 0x2705]);
  const horsListe = (texte: string): readonly number[] =>
    [...texte].map((c) => c.codePointAt(0) ?? 0).filter((cp) => cp > 0x7f && !AUTORISES.has(cp));

  it('exactement un pictogramme par objet', () => {
    expect(OBJETS).toHaveLength(SCENARIOS.length);
    for (const subject of OBJETS) expect(subject.match(/\p{Extended_Pictographic}/gu)).toHaveLength(1);
  });

  it('seuls — · et les quatre emoji sortent de l’ASCII', () => {
    for (const subject of OBJETS) expect(horsListe(subject)).toEqual([]);
    /* La sonde sait voir un « é » : sans ce controle, une liste trop large la rendrait verte pour toujours. */
    expect(horsListe(`${OBJETS[0] ?? ''} é`)).toEqual([0xe9]);
  });
});

describe('objet — deterministe, quel que soit l’ordre des entrees (#117, critere 5)', () => {
  it('permuter outcomes, executions, ordres, rejets et rejections ne change pas l’objet', () => {
    const outcomes = avecVerdict(DECLENCHE, rejetPar('MIN_CASH', 'COOLDOWN', 'MIN_CASH', 'REBALANCE_TOO_LARGE'));
    const executions: readonly ReportExecution[] = [
      { ...rejetsDe(true, false, true), ordres: ordresDe('EXECUTE', 'NON_LU', 'PARTIEL').ordres },
      { ...rejetsDe(false), strategy: 'ladder' },
      { ...ordresDe('NON_LU'), strategy: 'dca' },
    ];
    const inverse = (execution: ReportExecution): ReportExecution => ({
      ...execution,
      ordres: [...execution.ordres].reverse(),
      rejets: [...execution.rejets].reverse(),
    });
    const permute = (v: Verdict): Verdict => (v.status === 'REJECTED' ? { ...v, rejections: [...v.rejections].reverse() } : v);
    const attendu = objetDe({ outcomes, executions });
    const permutes = [...outcomes].reverse().map((o) => ({ ...o, verdict: permute(o.verdict) }));
    expect(objetDe({ outcomes: permutes, executions: [...executions].reverse().map(inverse) })).toBe(attendu);
    expect(objetDe({ outcomes: [...outcomes.slice(2), ...outcomes.slice(0, 2)], executions: [...executions.slice(1), executions[0]!] })).toBe(attendu);
    expect(attendu.endsWith(' — REJETE COOLDOWN,MIN_CASH,REBALANCE_TOO_LARGE')).toBe(true);
  });
});

describe('objet — le litteral ORDRES_EN_VOL est celui de la production (#117, critere 6)', () => {
  it('le rendu recopie le marqueur de src/jobs/daily.ts, comme HOLD_BTC_KEYS', () => {
    expect(REPORT_ORDRES_EN_VOL_MARKER).toBe(ORDRES_EN_VOL_MARKER);
    expect(ORDRES_EN_VOL_MARKER).toBe('ORDRES_EN_VOL');
  });
});

// --- #126 : l'encadre au palier et la mention discrete (epic #122, S1, S3, S5) ---

const MENTION =
  "Recul -26.17 % depuis le plus haut, sous le seuil d'alerte de -25 % : deja signale, prochain palier a -35 %.";
const DD_SIGNALE = {
  status: 'SIGNALED',
  drawdown: dec('-0.2617'),
  tier: dec('-0.25'),
  nextTier: dec('-0.35'),
  mention: MENTION,
} as const;
const DD_PALIER = (drawdown: string, tier: string) =>
  ({ status: 'ACTIVE', drawdown: dec(drawdown), tier: dec(tier), reason: 'ALERTE_DRAWDOWN : texte du franchissement' }) as const;
const encadre = (texte: string): string =>
  `<div style="background:#fdecec;color:#5c1410;border-left:3px solid #c0392b;padding:8px;margin:10px 0"><strong>ALERTE — </strong>${texte}</div>`;
const termeDAlerte = (html: string): boolean => lignes(html).some((ligne) => ligne.startsWith('alerte de drawdown |'));

describe('#126 — S3 : l’encadre d’un jour de palier dit le recul reel et le palier', () => {
  it('au palier -35, avec le recul reel', () => {
    const html = renderDailyReport(avecRun({ drawdownAlert: DD_PALIER('-0.3640', '-0.35') })).html;
    const texte = 'recul -36.40 % depuis le plus haut, nouveau palier -35 %.';
    expect(html).toContain(encadre(texte));
    expect(lignes(html)).toContain(`ALERTE — ${texte}`);
    expect(html).not.toContain('texte du franchissement');
  });

  it('au palier -45 pour un saut de plusieurs paliers : le palier le plus profond, le recul reel', () => {
    const html = renderDailyReport(avecRun({ drawdownAlert: DD_PALIER('-0.4700', '-0.45') })).html;
    expect(lignes(html)).toContain('ALERTE — recul -47.00 % depuis le plus haut, nouveau palier -45 %.');
  });

  it('un recul exactement sur le palier s’imprime avec ses deux decimales, le palier sans', () => {
    const html = renderDailyReport(avecRun({ drawdownAlert: DD_PALIER('-0.55', '-0.55') })).html;
    expect(lignes(html)).toContain('ALERTE — recul -55.00 % depuis le plus haut, nouveau palier -55 %.');
  });
});

describe('#126 — S1 : l’encadre et l’objet du franchissement sont inchanges', () => {
  it('au palier -25, le motif du run est repris tel quel, avec l’objet d’avant', () => {
    const mail = renderDailyReport(avecRun({ drawdownAlert: DD_PALIER('-0.2500', '-0.25') }));
    expect(mail.html).toContain(encadre('ALERTE_DRAWDOWN : texte du franchissement'));
    expect(mail.html).not.toContain('nouveau palier');
    expect(mail.subject).toBe(
      '🚨 Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — ALERTE DRAWDOWN (recul -25.00 %) — aucun declenchement',
    );
  });

  it('l’objet d’un jour de palier garde le format : alerte, recul reel, decision', () => {
    const mail = renderDailyReport(avecRun({ drawdownAlert: DD_PALIER('-0.3640', '-0.35') }));
    expect(mail.subject).toBe(
      '🚨 Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — ALERTE DRAWDOWN (recul -36.40 %) — aucun declenchement',
    );
  });
});

describe('#126 — S5 : un jour deja signale porte la mention discrete, sans alerte', () => {
  const html = renderDailyReport(avecRun({ drawdownAlert: DD_SIGNALE })).html;

  it('la mention est une ligne de texte simple, mot pour mot', () => {
    expect(lignes(html)).toContain(MENTION);
  });

  it('ni encadre, ni couleur d’alerte, ni mot ALERTE, et la balise de la mention ne porte ni couleur ni fond', () => {
    expect(html).not.toContain('ALERTE');
    expect(html).not.toContain('#c0392b');
    expect(html).not.toContain('#fdecec');
    const balise = /<(\w+) style="([^"]*)">Recul -26\.17/.exec(html);
    expect(balise).not.toBeNull();
    expect(balise?.[2]).not.toMatch(/color|background|border/);
  });

  it('la mention est au-dessus de l’en-tete, a la place de l’encadre', () => {
    const texte = lignes(html);
    expect(texte.indexOf(MENTION)).toBeGreaterThan(-1);
    expect(texte.indexOf(MENTION)).toBeLessThan(texte.indexOf('Valeur totale | P&L jour (TWR) | P&L cumule (TWR)'));
  });

  it('le lexique ne glose pas l’alerte de drawdown un jour deja signale', () => {
    expect(termeDAlerte(html)).toBe(false);
    expect(termeDAlerte(renderDailyReport(avecRun({ drawdownAlert: DD_PALIER('-0.3640', '-0.35') })).html)).toBe(true);
  });

  it('l’objet n’a ni 🚨 ni « ALERTE DRAWDOWN » : son emoji suit la table sans la ligne 1', () => {
    for (const [patch, emoji, fin] of [
      [{}, E_OK, AUCUN],
      [{ outcomes: PROD_DECLENCHE }, E_SYNC, UNE_JAMBE],
      [{ outcomes: avecVerdict(DECLENCHE, rejetPar('MIN_CASH')) }, E_AMBRE, 'REJETE MIN_CASH'],
    ] as const) {
      const subject = objetDe({ ...patch, drawdownAlert: DD_SIGNALE });
      expect(subject).not.toContain(E_ALERTE);
      expect(subject).not.toContain('ALERTE DRAWDOWN');
      expect(subject.startsWith(`${emoji} Ubac `)).toBe(true);
      expect(subject.endsWith(` — ${fin}`)).toBe(true);
    }
  });

  it('l’objet est celui d’un jour sans alerte, au caractere pres', () => {
    expect(objetDe({ drawdownAlert: DD_SIGNALE })).toBe(objetDe({ drawdownAlert: { status: 'INACTIVE' } }));
  });

  it('la mention est echappee', () => {
    const dangereuse = renderDailyReport(avecRun({ drawdownAlert: { ...DD_SIGNALE, mention: '<b>x</b>' } })).html;
    expect(dangereuse).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(dangereuse).not.toContain('<b>x</b>');
  });
});

describe('#126 — S5, rendu seul : INACTIVE donne directement au rendu, aucune mention', () => {
  it.each([
    ['recul au-dessus du seuil', { drawdownAlert: { status: 'INACTIVE' } }],
    [
      'recul indisponible',
      {
        drawdown: { status: 'UNAVAILABLE', code: 'NO_PREVIOUS_SNAPSHOT', reason: 'aucune photo anterieure' },
        drawdownAlert: { status: 'INACTIVE' },
      },
    ],
  ] as const)('%s', (_cas, patch) => {
    const html = renderDailyReport(avecRun(patch)).html;
    expect(html).not.toContain('deja signale');
    expect(html).not.toContain('ALERTE');
  });
});
