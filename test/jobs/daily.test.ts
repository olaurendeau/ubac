import { Decimal } from 'decimal.js';
import { describe, expect, it, vi } from 'vitest';

import type {
  AssetBalance,
  Carnet,
  CreateOrderBody,
  KeyPermissions,
  OpenOrder,
  OrderStatus,
  PortfolioBalances,
} from '../../src/adapters/coinbase.js';
import { openCoinbaseExecution } from '../../src/adapters/coinbase.js';
import type {
  CashFlowRecord,
  DecisionToRecord,
  ExecutedOrderRecord,
  PendingOrderRecord,
  RecordDecisionOutcome,
  SnapshotRecord,
  TransitionToRecord,
} from '../../src/adapters/db.js';
import { PORTFOLIO_KEYS, DRAWDOWN_ALERT_MARKER } from '../../src/jobs/snapshot.js';
import type { DrawdownAlert } from '../../src/jobs/snapshot.js';
import type { DailyCandle, DailyWindow } from '../../src/adapters/market.js';
import type { HttpOutcome, HttpRequest, HttpSend } from '../../src/adapters/http.js';
import { RUN_MARKER, openHealthcheck } from '../../src/adapters/healthcheck.js';
import type { Effets } from '../../src/adapters/inertes.js';
import { DECISION_NON_ECRITE, portsInertes } from '../../src/adapters/inertes.js';
import { openMailer } from '../../src/adapters/mailer.js';
import type { AlertEvent } from '../../src/adapters/notifier.js';
import { openNotifier } from '../../src/adapters/notifier.js';
import type { UbacConfig } from '../../src/config/env.js';
import { loadConfig, NTFY_CANAL_OUVERT } from '../../src/config/env.js';
import { expectedCalendar } from '../../src/fixture/normalise.js';
import { clientOrderId } from '../../src/core/order-id.js';
import { decide as decideRebalance } from '../../src/core/strategy/rebalance.js';
import type { Holdings } from '../../src/core/portfolio.js';
import type { Order, Price, Quantity, UsdcAmount } from '../../src/core/types.js';
import type { DailyPorts, DailyRunResult, RunClock } from '../../src/jobs/daily.js';
import { DailyRunError, NTFY_CANAL_OUVERT_LIGNE, ORDRES_EN_VOL_MARKER, RECALCUL_AU_MID, REFUS_RESYNC, reported, runDaily } from '../../src/jobs/daily.js';
import { RESYNC_MARKER } from '../../src/jobs/reconcile.js';
import { REPORT_TAG } from '../../src/report/daily-report.js';
import { ordreOuvert, photo, PORTFOLIO, qty, solde } from './doubles.js';

/**
 * Le run quotidien, §8 etapes 1 a 5, contre des doubles. **Aucun reseau, aucune
 * cle, aucune base** : les imports d'adapters ci-dessus sont des `import type`,
 * effaces a la compilation, et `src/jobs/daily.ts` n'en connait lui-meme que les
 * types — ni `ccxt` ni `pg` n'est charge. C'est ce que tient A20 de
 * `test/jobs/purete.test.ts`, et c'est ce qui rend le run eprouvable contre des
 * doubles plutot que contre une cle et une base.
 *
 * Quatre garde-fous sont eprouves ici, et chacun a sa mutation dans le rapport
 * du lot :
 *
 * - la reconciliation precede toute decision, et un abandon n'ecrit rien ;
 * - un trigger `NONE` est persiste comme les autres ;
 * - la fenetre demandee s'arrete au dernier jour **clos** ;
 * - deux runs le meme jour ne produisent qu'une decision par strategie, parce
 *   que la **base** refuse la seconde — pas parce que le code s'abstient.
 *
 * Les trois canaux du §9 sont eprouves **contre les vrais `openNotifier`,
 * `openMailer` et `openHealthcheck`**, montes chacun sur son transport double.
 * Un double de `Notifier`, de `Mailer` ou de `Healthcheck` aurait sonde le
 * cablage sans sonder ce qui part ; ici le corps reellement publie est lisible
 * des trois cotes, et les garanties « un compte rendu qui echoue ne fait pas
 * tomber le run » sont eprouvees sur le code qui les porte et non sur une
 * imitation complaisante. Pour le healthcheck cela va plus loin : un double
 * aurait laisse passer la seule chose qui compte — le marqueur present ou
 * absent — puisque c'est l'adapter qui le pose. Aucun reseau : `openHttp` n'est
 * jamais appele, les transports sont trois fonctions du test.
 *
 * **Trois transports et non un.** Les partager aurait rendu impossible de faire
 * echouer un canal sans les autres, donc impossible de distinguer « l'alerte
 * n'est pas partie », « le rapport n'est pas parti » et « le ping n'est pas
 * parti » — trois pannes differentes, dont les deux premieres doivent se voir
 * dans le pulse et le code de sortie, et la troisieme dans ni l'un ni l'autre.
 */

// --- Doubles ----------------------------------------------------------------

const RUN_DATE = '2026-09-12';
/** Le dernier jour clos au moment du run : la bougie du 12 est encore ouverte. */
const PRICED_ON = '2026-09-11';
const GIT_SHA = '15b29e4c0ffee1234567890abcdefabcdefabcde';

const BTC_CLOSE = '50000';
const ETH_CLOSE = '2500';

const price = (value: string): Price => new Decimal(value) as Price;

function bougies(window: DailyWindow, close: string): readonly DailyCandle[] {
  return expectedCalendar(window.firstDay, window.lastDay).map((date) => ({
    date,
    open: price(close),
    high: price(close),
    low: price(close),
    close: price(close),
  }));
}

function flux(occurredOn: string, amount: string, note: string | null = null): CashFlowRecord {
  return {
    id: `flux-${occurredOn}`,
    occurredAt: new Date(`${occurredOn}T09:00:00.000Z`),
    occurredOn,
    amount: new Decimal(amount) as UsdcAmount,
    note,
    origin: 'OPERATEUR',
  };
}

/** Un ordre execute tel que `latestExecutedOrders` le rend, denoue ce jour-la. */
function execute(occurredOn: string, side: 'BUY' | 'SELL', asset: string, qty: string, prix: string, fees: string): ExecutedOrderRecord {
  return {
    clientOrderId: `ubac-${occurredOn}`,
    side,
    asset,
    filledQty: new Decimal(qty) as Quantity,
    filledPrice: new Decimal(prix) as Price,
    fees: new Decimal(fees) as UsdcAmount,
    occurredAt: new Date(`${occurredOn}T07:30:00.000Z`),
    occurredOn,
    open: false,
  };
}

interface Scenario {
  readonly balances?: readonly AssetBalance[];
  readonly snapshot?: SnapshotRecord | undefined;
  readonly cashFlows?: readonly CashFlowRecord[];
  /** Ce que rend `latestCashFlows`, deja ordonne comme la base le ferait. */
  readonly mouvements?: readonly CashFlowRecord[];
  /** Ce que rend `latestExecutedOrders`, deja ordonne comme la base le ferait. */
  readonly ordresExecutes?: readonly ExecutedOrderRecord[];
  readonly closes?: Readonly<Record<'BTC' | 'ETH', string>>;
  /** Remplace la serie rendue : sert a produire une serie mal bornee. */
  readonly serie?: (asset: string, window: DailyWindow) => readonly DailyCandle[];
  readonly runDate?: string;
  /** Le transport du notifieur. Par defaut : tout part. */
  readonly transport?: HttpSend;
  /** Le transport de l'envoi Brevo. Par defaut : tout part. */
  readonly courrier?: HttpSend;
  /** Le transport du healthcheck. Par defaut : le ping passe. */
  readonly pulse?: HttpSend;
  /**
   * Le port qui leve, pour eprouver les chemins d'exception. Trois profondeurs
   * de l'enchainement : avant la premiere lecture, au milieu des lectures, apres
   * la derniere ecriture. `recordPlacement` leve a la **deuxieme** issue
   * seulement : la premiere jambe est placee et ecrite, la seconde placee et non ecrite.
   */
  readonly panne?:
    | 'keyPermissions'
    | 'dailyCandles'
    | 'latestCashFlows'
    | 'latestExecutedOrders'
    | 'recordSnapshot'
    | 'recordPlacement';
  /** La cle de phase 1, qui ne peut pas trader. Par defaut : celle de phase 3. */
  readonly sansTrade?: true;
  /** Les `client_order_id` que l'exchange rejette, comme un post-only qui croiserait. */
  readonly rejetes?: 'TOUS' | 'FONDS';
  /**
   * Ce que l'exchange dit d'un ordre place quand le run le relit. Par defaut :
   * ouvert, rien d'execute — un limit post-only au repos. `PANNE` : la lecture leve.
   * `MALFORME` : un statut sans quantite, que `suivre` ne sait pas classer — il leve.
   */
  readonly statut?: 'FILLED' | 'PARTIEL' | 'PANNE' | 'MALFORME';
  /** `log` leve sur toute ligne qui contient ce texte, avec `JOURNAL_HS`. */
  readonly journalEnPanne?: string;
  /** Variables d'environnement ajoutees a `ENV` avant `loadConfig`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Les lignes ouvertes d'`orders` au demarrage : les ordres d'un run precedent. */
  readonly enAttente?: readonly PendingOrderRecord[];
  /** Les ordres ouverts sur l'exchange au demarrage. */
  readonly ouverts?: readonly OpenOrder[];
  /**
   * Ce que l'exchange fait d'une annulation. Par defaut : il annule, et l'ordre
   * se relit `CANCELLED`. `REFUSEE` : refus pour une vraie raison, l'ordre reste
   * ouvert. `DEJA_DENOUE` : refus, l'ordre s'est rempli entre la lecture et
   * l'annulation. `PANNE` : l'envoi leve.
   */
  readonly annulation?: 'REFUSEE' | 'DEJA_DENOUE' | 'PANNE';
  /**
   * Ce que rend `bestBidAsk`. Par defaut : le meilleur vendeur a la cloture, le
   * meilleur acheteur un centime dessous — une vente part au prix de la cloture.
   * `PANNE` : la lecture leve.
   */
  readonly carnet?: Carnet | 'PANNE';
}

/** Ce que leve le port en panne. Reconnaissable, et sans rapport avec le metier. */
const PANNE = 'panne simulee';
/** Ce que leve le journal en panne : distinct de `PANNE`, pour savoir laquelle remonte. */
const JOURNAL_HS = 'journal hors service';

interface Harnais {
  readonly ports: DailyPorts;
  readonly clock: RunClock;
  readonly config: UbacConfig;
  readonly gitSha: string;
  readonly log: (line: string) => void;
  /** Les appels de port dans leur ordre reel. */
  readonly appels: string[];
  readonly lignes: string[];
  /** Les fenetres demandees a l'adapter de marche, par actif. */
  readonly fenetres: { asset: string; window: DailyWindow }[];
  /** Les instants passes a `recentCashFlows`. */
  readonly depuis: Date[];
  /** Le journal `decisions`, indexe par l'index unique du §4. */
  readonly table: Map<string, DecisionToRecord>;
  /** La table `snapshots`, indexee par sa cle primaire `run_date`. */
  readonly photos: Map<string, SnapshotRecord>;
  /** Les publications ntfy reellement tentees, corps JSON compris. */
  readonly pushes: { readonly url: string; readonly payload: NtfyPayload }[];
  /** Les envois Brevo reellement tentes, corps JSON compris. */
  readonly courriers: { readonly url: string; readonly payload: BrevoPayload }[];
  /** Les pings reellement tentes, corps en clair compris. Au plus un par run. */
  readonly pings: { readonly url: string; readonly body: string }[];
  /** Les corps envoyes a `create_order`, dans l'ordre de l'etape 6. */
  readonly corps: CreateOrderBody[];
  /** La table `orders`, par cle primaire : `PENDING <decision>`, `PLACED <exchange_id>` ou `REJECTED`. */
  readonly lignesOrdres: Map<string, string>;
  /** Les transitions reportees sur `orders` par l'etape 2bis, dans l'ordre. */
  readonly transitions: TransitionToRecord[];
}

/**
 * Le corps JSON que `notifier.ts` publie. Relu tel quel, sans indulgence.
 *
 * `tags` porte deux choses et dans cet ordre — l'evenement, puis la cle
 * deterministe de Q6a1. Le type le dit en tuple plutot qu'en tableau : une
 * sonde qui lirait `tags[0]` sur une liste dont l'ordre aurait change passerait
 * en silence.
 */
interface NtfyPayload {
  readonly topic: string;
  readonly title: string;
  readonly message: string;
  readonly priority: number;
  readonly tags: readonly [AlertEvent, string];
}

/**
 * Le corps JSON que `mailer.ts` publie sur `/v3/smtp/email`. La forme exacte
 * que Brevo a acceptee en reel ; `test/adapters/mailer.test.ts` la relit champ
 * par champ, ici on relit ce que **le run** y met.
 */
interface BrevoPayload {
  readonly sender: { readonly email: string };
  readonly to: readonly { readonly email: string }[];
  readonly subject: string;
  readonly htmlContent: string;
  readonly tags: readonly string[];
}

/**
 * L'environnement minimal que `src/config/env.ts` exige. Valeurs inventees et
 * inertes : aucun secret ne vit dans le depot, et `loadConfig` prend son
 * environnement en parametre precisement pour ne pas muter celui du processus.
 */
const ENV = {
  DATABASE_URL: 'postgres://ubac:mot-de-passe-de-test@localhost:5432/ubac',
  COINBASE_API_KEY: 'cle-de-test',
  COINBASE_API_SECRET: 'secret-de-test',
  COINBASE_PORTFOLIO_UUID: '00000000-0000-4000-8000-000000000001',
  BREVO_API_KEY: 'brevo-de-test',
  BREVO_SENDER: 'ubac@exemple.test',
  BREVO_RECIPIENT: 'operateur@exemple.test',
  NTFY_TOKEN: 'ntfy-de-test',
  HEALTHCHECK_URL: 'https://exemple.invalid/ping',
  NTFY_URL: 'https://exemple.invalid/ntfy',
  NTFY_TOPIC: 'ubac-test',
};

const PERMISSIONS: KeyPermissions = { canView: true, canTrade: true, portfolioUuid: PORTFOLIO };

/**
 * Le double de `recordDecision` reproduit **l'index unique**
 * `(run_date, strategy, is_shadow)` et rien d'autre : aucune condition
 * supplementaire, aucune lecture prealable. Que le vrai adapter traduise bien
 * le refus de Postgres en `ALREADY_RECORDED` est etabli par Q2, contre une base
 * jetable, dans `test/adapters/db.test.ts`.
 */
function harnais(scenario: Scenario = {}): Harnais {
  const appels: string[] = [];
  const lignes: string[] = [];
  const fenetres: { asset: string; window: DailyWindow }[] = [];
  const depuis: Date[] = [];
  const table = new Map<string, DecisionToRecord>();
  /*
   * `snapshots` a une cle primaire, pas un index unique refusant : l'adapter y
   * remplace la ligne du jour. Le double fait exactement cela, pour que ce soit
   * le code du run — et non le double — qui tienne la photo unique du jour.
   */
  const photos = new Map<string, SnapshotRecord>();
  const pushes: { url: string; payload: NtfyPayload }[] = [];
  const courriers: { url: string; payload: BrevoPayload }[] = [];
  const pings: { url: string; body: string }[] = [];
  const corps: CreateOrderBody[] = [];
  const lignesOrdres = new Map<string, string>();
  const transitions: TransitionToRecord[] = [];
  const annules = new Set<string>();
  const remplis = new Set<string>();
  if (scenario.snapshot !== undefined) photos.set(scenario.snapshot.runDate, scenario.snapshot);
  const runDate = scenario.runDate ?? RUN_DATE;
  const closes = scenario.closes ?? { BTC: BTC_CLOSE, ETH: ETH_CLOSE };

  const portfolio: PortfolioBalances = {
    portfolioUuid: PORTFOLIO,
    balances: scenario.balances ?? [],
  };

  const config = loadConfig({ ...ENV, ...scenario.env });
  const transport: HttpSend = async (request: HttpRequest): Promise<HttpOutcome> => {
    appels.push('notify');
    pushes.push({ url: request.url, payload: JSON.parse(request.body) as NtfyPayload });
    return scenario.transport === undefined
      ? { status: 'OK', httpStatus: 200 }
      : scenario.transport(request);
  };
  const postier: HttpSend = async (request: HttpRequest): Promise<HttpOutcome> => {
    appels.push('sendReport');
    courriers.push({ url: request.url, payload: JSON.parse(request.body) as BrevoPayload });
    return scenario.courrier === undefined
      ? { status: 'OK', httpStatus: 201 }
      : scenario.courrier(request);
  };
  const pulse: HttpSend = async (request: HttpRequest): Promise<HttpOutcome> => {
    appels.push('ping');
    pings.push({ url: request.url, body: request.body });
    return scenario.pulse === undefined ? { status: 'OK', httpStatus: 200 } : scenario.pulse(request);
  };

  // Memoisee comme celle du vrai lecteur : le run et l'executeur partagent une lecture.
  let cle: Promise<KeyPermissions> | undefined;
  const exchange: DailyPorts['exchange'] = {
    keyPermissions: () => {
      if (cle !== undefined) return cle;
      appels.push('keyPermissions');
      if (scenario.panne === 'keyPermissions') throw new Error(PANNE);
      cle = Promise.resolve(scenario.sansTrade === true ? { ...PERMISSIONS, canTrade: false } : PERMISSIONS);
      return cle;
    },
    balances: () => {
      appels.push('balances');
      return Promise.resolve(portfolio);
    },
    openOrders: () => {
      appels.push('openOrders');
      return Promise.resolve(scenario.ouverts ?? []);
    },
    bestBidAsk: () => {
      appels.push('bestBidAsk');
      if (scenario.carnet === 'PANNE') return Promise.reject(new Error(PANNE));
      const cote = (close: string) => ({ kind: 'COTE', bid: price(close).sub('0.01') as Price, ask: price(close) }) as const;
      return Promise.resolve(scenario.carnet ?? { BTC: cote(closes.BTC), ETH: cote(closes.ETH) });
    },
    orderStatus: (exchangeId) => {
      appels.push('orderStatus');
      if (scenario.statut === 'PANNE') return Promise.reject(new Error(PANNE));
      if (scenario.statut === 'MALFORME') return Promise.resolve({ kind: 'OPEN', exchangeId } as unknown as OrderStatus);
      const rempli = scenario.statut === 'FILLED' ? '0.14' : scenario.statut === 'PARTIEL' ? '0.05' : '0';
      const clos = annules.has(exchangeId) ? 'CANCELLED' : remplis.has(exchangeId) ? 'FILLED' : undefined;
      return Promise.resolve({
        kind: clos ?? (scenario.statut === 'FILLED' ? 'FILLED' : 'OPEN'),
        exchangeId,
        clientOrderId: exchangeId.replace(/^ex-/, ''),
        filled: qty(rempli),
        averageFilledPrice: rempli === '0' ? null : price('50050'),
        fees: new Decimal(rempli === '0' ? '0' : '1.2345') as UsdcAmount,
      });
    },
  };

  return {
    appels,
    lignes,
    fenetres,
    depuis,
    table,
    photos,
    pushes,
    courriers,
    pings,
    corps,
    lignesOrdres,
    transitions,
    gitSha: GIT_SHA,
    clock: { today: () => runDate, instant: () => new Date(`${runDate}T07:00:00.000Z`) },
    config,
    log: (line) => {
      if (scenario.journalEnPanne !== undefined && line.includes(scenario.journalEnPanne)) throw new Error(JOURNAL_HS);
      lignes.push(line);
    },
    ports: {
      exchange,
      market: {
        dailyCandles: (asset, window) => {
          appels.push(`dailyCandles:${asset}`);
          if (scenario.panne === 'dailyCandles') throw new Error(PANNE);
          fenetres.push({ asset, window });
          const rendue =
            scenario.serie?.(asset, window) ??
            bougies(window, asset === 'BTC' ? closes.BTC : closes.ETH);
          return Promise.resolve(rendue);
        },
      },
      db: {
        pendingOrders: () => {
          appels.push('pendingOrders');
          return Promise.resolve(scenario.enAttente ?? []);
        },
        latestSnapshot: () => {
          appels.push('latestSnapshot');
          const derniere = [...photos.keys()].sort().pop();
          return Promise.resolve(derniere === undefined ? undefined : photos.get(derniere));
        },
        /* La serie du graphe, lue sur la meme table que `latestSnapshot` et reduite aux deux colonnes que le rapport lit. */
        snapshotSeries: () => {
          appels.push('snapshotSeries');
          return Promise.resolve(
            [...photos.keys()].sort().map((runDate) => ({
              runDate,
              benchmarks: photos.get(runDate)?.benchmarks ?? {},
            })),
          );
        },
        recordSnapshot: (input) => {
          appels.push('recordSnapshot');
          if (scenario.panne === 'recordSnapshot') throw new Error(PANNE);
          photos.set(input.runDate, input);
          return Promise.resolve();
        },
        recentCashFlows: (since) => {
          appels.push('recentCashFlows');
          depuis.push(since);
          return Promise.resolve(scenario.cashFlows ?? []);
        },
        latestCashFlows: (limit) => {
          appels.push(`latestCashFlows:${String(limit)}`);
          if (scenario.panne === 'latestCashFlows') return Promise.reject(new Error(PANNE));
          return Promise.resolve((scenario.mouvements ?? []).slice(0, limit));
        },
        latestExecutedOrders: (limit) => {
          appels.push(`latestExecutedOrders:${String(limit)}`);
          if (scenario.panne === 'latestExecutedOrders') return Promise.reject(new Error(PANNE));
          return Promise.resolve((scenario.ordresExecutes ?? []).slice(0, limit));
        },
        recordDecision: (input) => {
          appels.push('recordDecision');
          const cle = `${input.intent.runDate}|${input.intent.strategy}|${String(input.isShadow)}`;
          if (table.has(cle)) {
            return Promise.resolve<RecordDecisionOutcome>({ status: 'ALREADY_RECORDED' });
          }
          table.set(cle, input);
          return Promise.resolve<RecordDecisionOutcome>({
            status: 'RECORDED',
            id: `decision-${String(table.size)}`,
          });
        },
        recordOrder: ({ order, decisionId }) => {
          appels.push('recordOrder');
          if (lignesOrdres.has(order.clientOrderId)) return Promise.resolve({ status: 'ALREADY_RECORDED' as const });
          lignesOrdres.set(order.clientOrderId, `PENDING ${decisionId}`);
          return Promise.resolve({ status: 'RECORDED' as const });
        },
        recordPlacement: (issue) => {
          appels.push('recordPlacement');
          if (scenario.panne === 'recordPlacement' && appels.filter((a) => a === 'recordPlacement').length === 2) {
            throw new Error(PANNE);
          }
          lignesOrdres.set(issue.clientOrderId, issue.kind === 'PLACED' ? `PLACED ${issue.exchangeId}` : 'REJECTED');
          return Promise.resolve();
        },
        recordTransition: (transition) => {
          appels.push('recordTransition');
          transitions.push(transition);
          return Promise.resolve({ status: 'RECORDED' as const });
        },
      },
      notifier: openNotifier(config.secrets, transport),
      mailer: openMailer(config.secrets, postier),
      healthcheck: openHealthcheck(config.secrets, pulse),
      /*
       * Le **vrai** port, compose comme `daily-main.ts` le compose, sur un
       * transport d'ecriture qui compte et rend ce que l'exchange rendrait :
       * `can_trade` y est verifie pour de bon (E7).
       */
      execution: () => {
        appels.push('ouvrirExecution');
        return openCoinbaseExecution(
          {
            write: (route) => {
              if (route.kind === 'cancel_orders') {
                appels.push('cancelOrders');
                if (scenario.annulation === 'PANNE') return Promise.reject(new Error(PANNE));
                return Promise.resolve({
                  results: route.exchangeIds.map((order_id) => {
                    if (scenario.annulation === 'REFUSEE') {
                      return { success: false, failure_reason: 'COMMANDER_REJECTED_CANCEL_ORDER', order_id };
                    }
                    if (scenario.annulation === 'DEJA_DENOUE') {
                      remplis.add(order_id);
                      return { success: false, failure_reason: 'UNKNOWN_CANCEL_ORDER', order_id };
                    }
                    annules.add(order_id);
                    return { success: true, failure_reason: 'UNKNOWN_CANCEL_FAILURE_REASON', order_id };
                  }),
                });
              }
              appels.push('placeOrder');
              corps.push(route.body);
              const id = route.body.client_order_id;
              return Promise.resolve(
                scenario.rejetes === 'TOUS'
                  ? { success: false, error_response: { error: 'INVALID_LIMIT_PRICE_POST_ONLY' } }
                  : scenario.rejetes === 'FONDS'
                    ? { success: false, error_response: { error: 'INSUFFICIENT_FUND' } }
                    : { success: true, success_response: { order_id: `ex-${id}`, client_order_id: id } },
              );
            },
          },
          exchange,
        );
      },
    },
  };
}

/** Le corps du ping du run, ou `undefined` si aucun ping n'est parti. */
const corpsDuPing = (h: Harnais): string | undefined => h.pings[0]?.body;

/** Les evenements pousses, dans l'ordre d'envoi. Premier tag, cf. `NtfyPayload`. */
const evenements = (h: Harnais): AlertEvent[] => h.pushes.map((push) => push.payload.tags[0]);

/** La cle deterministe de Q6a1 : `cle-` et douze hexadecimaux, jamais autre chose. */
const CLE = expect.stringMatching(/^cle-[0-9a-f]{12}$/) as unknown as string;

const lance = (h: Harnais): Promise<DailyRunResult> => runDaily(h);

/** L'issue d'un run et ce qu'il a ecrit sur stderr : le seul temoin de ce que le `finally` de l'etape 6 avale. */
async function avecStderr(h: Harnais): Promise<{ issue: PromiseSettledResult<unknown>; stderr: string }> {
  const espion = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const [issue] = await Promise.allSettled([lance(h)]);
  const stderr = espion.mock.calls.map(([chunk]) => String(chunk)).join('');
  espion.mockRestore();
  return { issue, stderr };
}

function complete(result: DailyRunResult): Extract<DailyRunResult, { status: 'COMPLETED' }> {
  if (result.status !== 'COMPLETED') {
    throw new Error(`run abandonne : ${result.abort.reason}`);
  }
  return result;
}

/**
 * Une photo de la veille, **chainable** : elle porte l'indice de croissance.
 * Sans lui, l'etape 7 refuse d'en reposer une (`NO_CARRIED_INDEX`) et le cache
 * ne se rafraichirait pas — ce qui rendrait muettes les sondes de Q10.
 */
function cache(positions: Readonly<Record<string, Quantity>>, total: string): SnapshotRecord {
  return photo(positions, {
    runDate: PRICED_ON,
    totalValueUsdc: new Decimal(total) as UsdcAmount,
    benchmarks: {
      [PORTFOLIO_KEYS.index]: new Decimal('1'),
      [PORTFOLIO_KEYS.peak]: new Decimal('1'),
    },
    createdAt: new Date(`${PRICED_ON}T07:00:00.000Z`),
  });
}

/** Portefeuille a la cible exacte : 40 000 / 30 000 / 30 000 sur 100 000 USDC. */
const DANS_LA_BANDE: readonly AssetBalance[] = [
  solde('BTC', '0.8'),
  solde('ETH', '12'),
  solde('USDC', '30000'),
];

/** Cash a 10 % : sous la borne basse de 24 %, le declencheur A tire. */
const HORS_BANDE: readonly AssetBalance[] = [
  solde('BTC', '1'),
  solde('ETH', '16'),
  solde('USDC', '10000'),
];

/**
 * Cash a 2 % : le retour a la cible deplace 28 % du portefeuille, au-dela de
 * `REBALANCE_TOO_LARGE_PCT` (25 %). `HORS_BANDE`, a 20 %, passe depuis le
 * relevement du plafond du 2026-11-12 : les cas de refus prennent celui-ci.
 */
const TROP_AMPLE: readonly AssetBalance[] = [
  solde('BTC', '1'),
  solde('ETH', '19.2'),
  solde('USDC', '2000'),
];

const LES_QUATRE = ['rebalance', 'rebalance_ab', 'ladder', 'dca'];

// --- Enchainement -----------------------------------------------------------

describe('§8 etapes 1 a 5 — l’enchainement du run', () => {
  it('journalise le git_sha au demarrage, apres le healthcheck de la cle', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    expect(h.appels[0]).toBe('keyPermissions');
    expect(h.lignes[0]).toContain(`git_sha=${GIT_SHA}`);
    expect(h.lignes[0]).toContain(`run_date=${RUN_DATE}`);
  });

  /*
   * L'ordre entier, et pas seulement « la reconciliation d'abord » : c'est le
   * meme test qui dit que les prix sont lus apres les soldes et que rien n'est
   * ecrit avant d'avoir tout lu.
   */
  it('reconcilie avant de lire les prix, et n’ecrit qu’apres avoir tout lu', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    expect(h.appels).toEqual([
      'keyPermissions',
      // E7 : le port d'execution s'ouvre au demarrage, sur la meme lecture de la cle.
      'ouvrirExecution',
      'balances',
      'openOrders',
      'pendingOrders',
      'latestSnapshot',
      'dailyCandles:BTC',
      'dailyCandles:ETH',
      'recentCashFlows',
      // Seconde lecture de la meme ligne : la reconciliation y prend les
      // positions, l'etape 7 la valeur et l'indice. Aucun flux n'est redemande,
      // faute de photo precedente.
      'latestSnapshot',
      // La serie du graphe du rapport, lue ici et pas juste avant l'envoi : une
      // lecture posterieure aux ecritures ferait echouer, apres coup, un run qui
      // a deja tout ecrit.
      'snapshotSeries',
      // Les derniers mouvements du rapport, au meme endroit et pour le meme motif ;
      // huit de chaque source, le nombre que la section affiche.
      'latestCashFlows:8',
      'latestExecutedOrders:8',
      'recordDecision',
      'recordDecision',
      'recordDecision',
      'recordDecision',
      // La photo ferme le run : un abandon rend avant d'y arriver.
      'recordSnapshot',
      // Puis le compte rendu, hors de l'enchainement : ici rien n'alerte, donc
      // le rapport vient seul apres la derniere ecriture.
      'sendReport',
      // Et le ping ferme le tout, apres la derniere ecriture comme apres le
      // dernier compte rendu. Le rang relatif des trois est sonde plus bas.
      'ping',
    ]);
  });

  /*
   * **Q10 : la divergence ne coupe plus le run.** Avant ce lot, ce scenario
   * rendait `ABORTED` sans rien ecrire — donc sans poser de photo, donc en
   * condamnant tous les runs suivants a relire le meme cache faux. Desormais le
   * cache se rend : le run decide sur les soldes de l'exchange, journalise ses
   * quatre lignes et repose une photo aux quantites reelles.
   */
  it('resynchronise sur divergence et poursuit le run jusqu’a la photo', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      // 0.9 BTC en interne contre 0.8 reels : 11 % d'ecart, au-dela de 1 %.
      snapshot: cache({ BTC: qty('0.9'), ETH: qty('12'), USDC: qty('30000') }, '100000'),
    });
    const result = complete(await lance(h));

    expect(result.resync.status).toBe('RESYNCHRONIZED');
    // Les soldes decides sont ceux de l'exchange, jamais ceux du cache.
    expect(result.holdings.BTC.toString()).toBe('0.8');
    expect(h.table.size).toBe(LES_QUATRE.length);
    expect(h.appels).toContain('recordSnapshot');
    // Et la photo reposee porte les quantites reelles : c'est le rafraichissement.
    expect(h.photos.get(RUN_DATE)?.positions.BTC?.toString()).toBe('0.8');
  });

  /*
   * **La trace durable du lot.** L'alerte reveille le jour meme ; elle ne se
   * relit pas six mois plus tard. Le marqueur en tete de `decisions.reason` est
   * ce qui permet a un lecteur du journal des decisions de dire « ce jour-la,
   * quelqu'un a bouge le portefeuille hors du systeme ». Les **quatre** lignes le
   * portent : l'etat resynchronise est celui du portefeuille, pas d'une
   * strategie, et c'est la ligne qu'on ne lit pas qui mentirait.
   */
  it('marque les quatre lignes de decisions, et seulement un jour de resynchronisation', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      snapshot: cache({ BTC: qty('0.9'), ETH: qty('12'), USDC: qty('30000') }, '100000'),
    });
    await lance(h);

    const motifs = [...h.table.values()].map((d) => d.intent.reason);
    expect(motifs).toHaveLength(LES_QUATRE.length);
    for (const motif of motifs) expect(motif.startsWith(RESYNC_MARKER)).toBe(true);
    // Le motif de la strategie survit au marqueur : il le precede, il ne le remplace pas.
    expect(motifs.every((m) => m.split('\n').length > 1)).toBe(true);

    const sain = harnais({ balances: DANS_LA_BANDE });
    await lance(sain);
    for (const decision of sain.table.values()) {
      expect(decision.intent.reason).not.toContain(RESYNC_MARKER);
    }
  });

  /*
   * Les quatre strategies sont decidees avant que la premiere ne soit ecrite.
   * Sans ce deux-temps, une strategie indecidable laisserait derriere elle les
   * lignes des precedentes, et le run du jour serait a moitie journalise.
   */
  it('abandonne si une strategie ne peut pas decider, avant toute ecriture', async () => {
    const nonFini: CashFlowRecord = { ...flux('2026-09-10', '1'), amount: new Decimal(Number.NaN) as UsdcAmount };
    const h = harnais({ balances: DANS_LA_BANDE, cashFlows: [nonFini] });
    const result = await lance(h);

    expect(result.status).toBe('ABORTED');
    if (result.status === 'ABORTED' && result.abort.step === 'DECIDE') {
      expect(result.abort.strategy).toBe('rebalance');
      expect(result.abort.code).toBe('INVALID_CASH_FLOW');
    } else {
      expect.unreachable('un flux non fini doit arreter la decision');
    }
    expect(h.table.size).toBe(0);
    expect(h.appels).not.toContain('recordSnapshot');
  });

  /*
   * La date de run vient de l'exterieur : c'est un argument, pas une lecture
   * d'horloge. Trois formes la rendent inutilisable, et les trois sont sondees
   * parce qu'elles ne tombent pas au meme endroit : la chaine hors motif, le
   * mois inexistant que le constructeur refuse, et le **report silencieux** —
   * `new Date('2026-02-30T00:00:00.000Z')` rend le 2 mars sous Node 22, et une
   * date reportee decalerait la fenetre de marche sans rien dire.
   */
  it.each(['12 septembre', '2026-13-01', '2026-02-30'])(
    'refuse la date de run « %s » avant toute lecture de marche',
    async (runDate) => {
      const h = harnais({ balances: DANS_LA_BANDE, runDate });

      await expect(lance(h)).rejects.toThrow(DailyRunError);
      expect(h.appels).not.toContain('dailyCandles:BTC');
      expect(h.table.size).toBe(0);
    },
  );

  /*
   * Le cas constate en reel sur le compte de l'operateur : portefeuille vide,
   * valeur totale nulle, aucun poids definissable. Le run abandonne proprement et
   * **n'ecrit rien** — ni decision, ni photo. Depuis la base, cet abandon reste
   * indistinguable d'un job qui n'a pas tourne ; c'est l'alerte `RUN_ABORTED` qui
   * fait desormais la difference, et le bloc « §9 » plus bas la sonde. Ce lot ne
   * doit pas non plus aggraver la chose en photographiant un run abandonne.
   */
  it('abandonne sur un portefeuille non valorisable, sans ecrire ni decision ni photo', async () => {
    const h = harnais({ balances: [solde('BTC', '0'), solde('ETH', '0'), solde('USDC', '0')] });
    const result = await lance(h);

    expect(result.status).toBe('ABORTED');
    if (result.status === 'ABORTED') expect(result.abort.step).toBe('VALUATION');
    expect(h.table.size).toBe(0);
    expect(h.appels).not.toContain('recordSnapshot');
    expect(h.photos.size).toBe(0);
  });
});

// --- L'impasse reelle, fermee de bout en bout -------------------------------

/**
 * **Le cas qui a motive le lot, rejoue tel quel.** L'operateur a reequilibre son
 * portefeuille a la main, hors du systeme, entre deux runs : BTC 0,0159 → 0,0284,
 * ETH 0,5155 → 0,6729, USDC 2 946 → 1 620. Le run suivant a trouve 44 %, 23 % et
 * 45 % d'ecart et abandonne **avant toute ecriture**, donc sans poser de nouvelle
 * photo — si bien que le run d'apres relisait la meme photo perimee et abandonnait
 * de nouveau. Chaque jour, pour toujours.
 *
 * Ce bloc ne sonde pas un run mais **deux, consecutifs**, et c'est le second qui
 * porte l'affirmation : sans le rafraichissement, il abandonnerait comme le
 * premier. Un test sur un run unique laisserait passer une implementation qui
 * alerte, marque, et oublie de reposer la photo.
 */
describe('une intervention manuelle ne condamne plus le job', () => {
  const REEL: readonly AssetBalance[] = [
    solde('BTC', '0.0284'),
    solde('ETH', '0.6729'),
    solde('USDC', '1620'),
  ];
  /**
   * Ce que la base croyait encore : la photo d'avant l'intervention. Elle valait
   * 5 029,75 USDC aux clotures du double — le reequilibrage manuel a deplace de
   * la valeur entre lignes, il n'a pas apporte d'argent.
   */
  const CACHE_PERIME = cache(
    { BTC: qty('0.0159'), ETH: qty('0.5155'), USDC: qty('2946') },
    '5029.75',
  );
  const LENDEMAIN = '2026-09-13';

  it('le premier run resynchronise, alerte, et repose une photo aux soldes reels', async () => {
    const h = harnais({ balances: REEL, snapshot: CACHE_PERIME });
    const result = complete(await lance(h));

    expect(result.resync.status).toBe('RESYNCHRONIZED');
    expect(evenements(h)).toContain('RECONCILIATION_DRIFT');
    const reposee = h.photos.get(RUN_DATE);
    expect(reposee?.positions.BTC?.toString()).toBe('0.0284');
    expect(reposee?.positions.ETH?.toString()).toBe('0.6729');
    expect(reposee?.positions.USDC?.toString()).toBe('1620');
  });

  /*
   * **L'impasse elle-meme.** Le second run part de la photo que le premier a
   * posee, sur les memes soldes reels : plus aucune divergence, aucune alerte de
   * reconciliation, et une journee ordinaire. C'est exactement ce que l'ancien
   * comportement rendait impossible.
   */
  it('le second run conclut normalement, sans divergence ni alerte', async () => {
    const premier = harnais({ balances: REEL, snapshot: CACHE_PERIME });
    await lance(premier);

    /*
     * **Le controle qui empeche cette sonde de mentir.** Si le premier run
     * abandonnait — le comportement d'avant Q10 — il ne poserait aucune photo, le
     * second partirait sans cache et conclurait pour la mauvaise raison :
     * `NO_INTERNAL_STATE` au lieu d'une comparaison reussie. La sonde passerait
     * alors sur le code qu'elle est censee interdire.
     */
    const reposee = premier.photos.get(RUN_DATE);
    expect(reposee?.positions.BTC?.toString()).toBe('0.0284');

    const second = harnais({ balances: REEL, snapshot: reposee, runDate: LENDEMAIN });
    const result = complete(await lance(second));

    expect(result.resync.status).toBe('NOT_NEEDED');
    expect(evenements(second)).not.toContain('RECONCILIATION_DRIFT');
    expect(second.table.size).toBe(LES_QUATRE.length);
    for (const decision of second.table.values()) {
      expect(decision.intent.reason).not.toContain(RESYNC_MARKER);
    }
    expect(reported(result)).toBe(true);
  });

  /*
   * Et la trace reste lisible apres coup : le journal des decisions distingue le
   * jour de l'intervention du lendemain, sans qu'on ait rien conserve d'autre que
   * la base. C'est la moitie du marqueur qu'une alerte ne peut pas tenir.
   */
  it('le journal des decisions distingue les deux jours', async () => {
    const premier = harnais({ balances: REEL, snapshot: CACHE_PERIME });
    await lance(premier);
    const second = harnais({
      balances: REEL,
      snapshot: premier.photos.get(RUN_DATE),
      runDate: LENDEMAIN,
    });
    await lance(second);
    expect(second.table.size).toBe(LES_QUATRE.length);

    const marquees = (h: Harnais): string[] =>
      [...h.table.keys()].filter((cle) =>
        (h.table.get(cle)?.intent.reason ?? '').includes(RESYNC_MARKER),
      );
    expect(marquees(premier)).toHaveLength(LES_QUATRE.length);
    expect(marquees(second)).toEqual([]);
  });
});

// --- La bougie du jour en cours ---------------------------------------------

describe('§8 etape 3 — la fenetre s’arrete au dernier jour clos', () => {
  it('demande les 200 jours qui finissent la veille du run, jamais le jour en cours', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    const attendue: DailyWindow = { firstDay: '2026-02-24', lastDay: PRICED_ON };
    expect(h.fenetres).toEqual([
      { asset: 'BTC', window: attendue },
      { asset: 'ETH', window: attendue },
    ]);
    // 200 jours bornes incluses : le compte est celui de la spec, pas 199 ni 201.
    expect(expectedCalendar(attendue.firstDay, attendue.lastDay)).toHaveLength(200);
    // La fenetre entiere ressort du run : les benchmarks la consommeront sans
    // relire l'API, et une serie tronquee se verrait ici.
    const result = complete(await lance(h));
    expect(result.history.BTC).toHaveLength(200);
    expect(result.history.ETH[199]?.date).toBe(PRICED_ON);
  });

  /*
   * Le controle de bornes n'est pas decoratif. Une serie qui va jusqu'au jour du
   * run porte une cloture qui n'en est pas une — mesuree mouvante par Q3 — et
   * une decision prise dessus serait fausse sans qu'aucun seuil ne morde.
   */
  it('refuse une serie qui inclut la bougie du jour en cours', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      serie: (_asset, window) => bougies({ firstDay: window.firstDay, lastDay: RUN_DATE }, BTC_CLOSE),
    });

    await expect(lance(h)).rejects.toThrow(DailyRunError);
    await expect(lance(h)).rejects.toThrow(/dernier jour clos/);
  });

  it('refuse une serie vide', async () => {
    const h = harnais({ balances: DANS_LA_BANDE, serie: () => [] });
    await expect(lance(h)).rejects.toThrow(/serie de bougies vide/);
  });

  it('prend la cloture du dernier jour clos, sans jamais passer par un flottant', async () => {
    // Une valeur qu'un double binaire ne sait pas porter : Number la reecrit.
    const exact = '50000.123456789012345';
    expect(String(Number(exact))).not.toBe(exact);

    const h = harnais({ balances: DANS_LA_BANDE, closes: { BTC: exact, ETH: ETH_CLOSE } });
    const result = complete(await lance(h));

    expect(result.pricedOn).toBe(PRICED_ON);
    expect(result.prices.BTC.toString()).toBe(exact);
  });
});

// --- Les quatre strategies --------------------------------------------------

describe('§8 etape 5 — une decision par strategie, trigger NONE compris', () => {
  it('ecrit les quatre lignes d’un run sans action', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    const result = complete(await lance(h));

    expect(result.outcomes.map((o) => o.strategy)).toEqual(LES_QUATRE);
    expect(result.outcomes.map((o) => o.intent.trigger)).toEqual(['NONE', 'NONE', 'NONE', 'NONE']);
    expect(result.outcomes.map((o) => o.recorded.status)).toEqual([
      'RECORDED',
      'RECORDED',
      'RECORDED',
      'RECORDED',
    ]);
    expect([...h.table.keys()]).toEqual([
      `${RUN_DATE}|rebalance|false`,
      `${RUN_DATE}|rebalance_ab|true`,
      `${RUN_DATE}|ladder|true`,
      `${RUN_DATE}|dca|true`,
    ]);
  });

  it('journalise le git_sha, l’instant injecte et les poids constates sur chaque ligne', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    for (const ligne of h.table.values()) {
      expect(ligne.gitSha).toBe(GIT_SHA);
      expect(ligne.createdAt.toISOString()).toBe(`${RUN_DATE}T07:00:00.000Z`);
      expect(ligne.intent.weightsBefore.USDC.toString()).toBe('0.3');
      expect(ligne.verdict.status).toBe('ACCEPTED');
    }
  });

  /*
   * Le plafond reduit de la phase 3, constate sur le run (E32) : le retour a la
   * cible deplace 28 % du portefeuille, au-dela de `REBALANCE_TOO_LARGE_PCT`. Le
   * run entier est refuse, sans rabotage (O2 = 3), et le refus n'est pas
   * silencieux : la ligne porte le verdict, l'alerte porte l'ampleur et le plafond.
   */
  it('persiste aussi un run qui declenche, avec ses jambes et son verdict', async () => {
    const h = harnais({ balances: TROP_AMPLE });
    const result = complete(await lance(h));

    const [production] = result.outcomes;
    expect(production?.strategy).toBe('rebalance');
    expect(production?.isShadow).toBe(false);
    expect(production?.intent.trigger).toBe('CASH_BAND');
    // Retour a la cible : deux ventes, 28 % de la valeur totale.
    expect(production?.intent.legs.map((l) => `${l.side} ${l.asset} ${l.amount.toString()}`)).toEqual([
      'SELL BTC 10000',
      'SELL ETH 18000',
    ]);
    const refus = { status: 'REJECTED', rejections: [expect.objectContaining({ code: 'REBALANCE_TOO_LARGE' })] };
    expect(production?.verdict).toEqual(refus);
    expect(h.table.get(`${RUN_DATE}|rebalance|false`)?.verdict).toEqual(refus);
    expect(h.table.size).toBe(4);
    const alerte = h.pushes.find((p) => p.payload.title.endsWith('reequilibrage trop gros, rebalance'));
    expect(alerte?.payload.message).toMatch(/28\.0000 % de 100000, au-dela de \d+(\.\d+)? %/);
  });

  it('le ladder journalise NONE : sans ancre persistee, rien ne se franchit', async () => {
    const h = harnais({ balances: HORS_BANDE });
    const result = complete(await lance(h));

    const ladder = result.outcomes.find((o) => o.strategy === 'ladder');
    expect(ladder?.intent.trigger).toBe('NONE');
    expect(ladder?.intent.legs).toEqual([]);
    expect(ladder?.intent.reason).toContain('ancre posee');
    // Le ladder ne vise aucune allocation : la cible recopie les poids constates.
    expect(ladder?.intent.weightsTarget).toEqual(ladder?.intent.weightsBefore);
  });

  it('le DCA achete le jour calendaire, et son achat est journalise', async () => {
    const h = harnais({ balances: DANS_LA_BANDE, runDate: '2026-10-01' });
    const result = complete(await lance(h));

    const dca = result.outcomes.find((o) => o.strategy === 'dca');
    expect(dca?.intent.legs.map((l) => l.amount.toString())).toEqual(['250', '250']);
    expect(dca?.intent.trigger).toBe('NONE');
  });

  /*
   * Le declencheur B distingue les deux configurations, et c'est `core/config.ts`
   * qui le fige (C13). Sans cette assertion, les deux lignes pourraient etre la
   * meme decision ecrite deux fois sous deux noms.
   */
  it('la configuration shadow arme le declencheur B, la production ne l’arme pas', async () => {
    // Ratio BTC/ETH a 2.0, au-dessus de la borne haute 1.733 : B tire, A non.
    const h = harnais({
      balances: [solde('BTC', '0.8'), solde('ETH', '8'), solde('USDC', '27000')],
      closes: { BTC: '50000', ETH: '2500' },
    });
    const result = complete(await lance(h));

    const parNom = new Map(result.outcomes.map((o) => [o.strategy, o]));
    expect(parNom.get('rebalance')?.intent.trigger).toBe('NONE');
    expect(parNom.get('rebalance_ab')?.intent.trigger).toBe('RATIO_BAND');
  });
});

// --- Les flux de tresorerie -------------------------------------------------

describe('§8 etape 4 — les cash_flows recents gelent le declencheur A', () => {
  it('demande la fenetre de carence, et un apport recent empeche le run de tirer', async () => {
    const h = harnais({
      balances: HORS_BANDE,
      cashFlows: [flux('2026-09-10', '5000', 'virement mensuel'), flux('2026-09-11', '-100')],
    });
    const result = complete(await lance(h));

    // Sept jours de carence : la fenetre commence sept jours avant le run.
    expect(h.depuis.map((d) => d.toISOString())).toEqual(['2026-09-05T00:00:00.000Z']);
    expect(result.cashFlows.map((f) => f.occurredOn)).toEqual(['2026-09-10', '2026-09-11']);
    // `note` traverse la frontiere : `null` cote base, absent cote noyau.
    expect(result.cashFlows.map((f) => f.note)).toEqual(['virement mensuel', undefined]);

    const production = result.outcomes[0];
    expect(production?.intent.trigger).toBe('NONE');
    expect(production?.intent.reason).toContain('apport');
    // Le meme portefeuille sans apport tire : la difference vient bien du flux.
    const sansApport = complete(await lance(harnais({ balances: HORS_BANDE })));
    expect(sansApport.outcomes[0]?.intent.trigger).toBe('CASH_BAND');
  });
});

// --- Idempotence ------------------------------------------------------------

describe('§4 — deux runs le meme jour, une seule decision par strategie', () => {
  /*
   * Le second run est reellement lance, pas simule par un compteur d'appels.
   * C'est la difference entre « le code ne rappelle pas » et « la base refuse »,
   * et seule la seconde est l'idempotence que le §4 promet.
   */
  it('le second run rejoue tout et se fait refuser par l’index unique', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });

    const premier = complete(await lance(h));
    const second = complete(await lance(h));

    expect(premier.outcomes.map((o) => o.recorded.status)).toEqual([
      'RECORDED',
      'RECORDED',
      'RECORDED',
      'RECORDED',
    ]);
    expect(second.outcomes.map((o) => o.recorded.status)).toEqual([
      'ALREADY_RECORDED',
      'ALREADY_RECORDED',
      'ALREADY_RECORDED',
      'ALREADY_RECORDED',
    ]);

    // Huit tentatives d'ecriture, quatre lignes : le refus vient de la base.
    expect(h.appels.filter((a) => a === 'recordDecision')).toHaveLength(8);
    expect(h.table.size).toBe(4);
  });

  it('un run le lendemain ecrit ses propres lignes', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    const lendemain: Harnais = { ...h, clock: { today: () => '2026-09-13', instant: h.clock.instant } };
    const result = complete(await lance(lendemain));

    expect(result.outcomes.map((o) => o.recorded.status)).toEqual([
      'RECORDED',
      'RECORDED',
      'RECORDED',
      'RECORDED',
    ]);
    expect(h.table.size).toBe(8);
  });
});

// --- Etape 7 et alerte de drawdown --------------------------------------------------

/** Une photo de la veille, chainable : positions accordees et indice a 1. */
function veille(total: string): SnapshotRecord {
  return cache({ BTC: qty('1'), ETH: qty('16'), USDC: qty('10000') }, total);
}

/** Meme photo, aux positions de `TROP_AMPLE` : sans cela le run resynchronise sur divergence. */
function veilleAmple(total: string): SnapshotRecord {
  return cache({ BTC: qty('1'), ETH: qty('19.2'), USDC: qty('2000') }, total);
}

describe('§6, §8 etape 7 — la photo du jour et l’alerte de drawdown', () => {
  /*
   * Decision du 2026-11-21 : le drawdown ne suspend plus. Les deux cotes du seuil
   * sur le meme portefeuille hors bande — a 200 000 USDC la veille le recul vaut
   * 50 %, a 130 000 il vaut 23 % — doivent donner la meme decision de production :
   * seule l'alerte differe.
   */
  it('au-dela du seuil, la production decide normalement et l’alerte part', async () => {
    const h = harnais({ balances: HORS_BANDE, snapshot: veille('200000') });
    const result = complete(await lance(h));

    expect(result.drawdownAlert.status).toBe('ACTIVE');
    const parNom = new Map(result.outcomes.map((o) => [o.strategy, o]));
    expect(parNom.get('rebalance')?.intent.trigger).toBe('CASH_BAND');
    expect(parNom.get('rebalance')?.intent.legs).toHaveLength(2);
    expect(parNom.get('rebalance_ab')?.intent.trigger).toBe('CASH_BAND');
    expect(parNom.get('dca')?.isShadow).toBe(true);
    expect(h.table.size).toBe(4);
    expect(evenements(h)).toContain('DRAWDOWN');
  });

  /*
   * La borne elle-meme : 100 000 -> 75 000 USDC fait exactement -25 %, et la
   * production, qui a du cash a 46,7 %, achete. C'est le motif de la decision :
   * un plongeon est le moment de continuer a acheter.
   */
  it('a -25 % pile, la production decide normalement (achats) et l’alerte part', async () => {
    const positions = { BTC: qty('0.4'), ETH: qty('8'), USDC: qty('35000') };
    const h = harnais({
      balances: [solde('BTC', '0.4'), solde('ETH', '8'), solde('USDC', '35000')],
      snapshot: cache(positions, '100000'),
    });
    const result = complete(await lance(h));

    expect(result.drawdown.status === 'COMPUTED' && result.drawdown.drawdown.toString()).toBe('-0.25');
    expect(result.drawdownAlert.status).toBe('ACTIVE');
    const production = result.outcomes.find((o) => !o.isShadow);
    expect(production?.intent.trigger).toBe('CASH_BAND');
    expect(production?.intent.legs.length).toBeGreaterThan(0);
    expect(production?.intent.legs.every((jambe) => jambe.side === 'BUY')).toBe(true);
    expect(production?.verdict.status).toBe('ACCEPTED');
    expect(evenements(h)).toContain('DRAWDOWN');
  });

  it('a -23 %, sous le seuil, aucune alerte et la meme decision', async () => {
    const h = harnais({ balances: HORS_BANDE, snapshot: veille('130000') });
    const result = complete(await lance(h));

    expect(result.drawdownAlert.status).toBe('INACTIVE');
    expect(result.outcomes.find((o) => !o.isShadow)?.intent.trigger).toBe('CASH_BAND');
    expect(evenements(h)).not.toContain('DRAWDOWN');
    expect(h.lignes.some((l) => l.includes(DRAWDOWN_ALERT_MARKER))).toBe(false);
  });

  /*
   * La trace : le seuil atteint reste lisible dans le journal du run, et la ligne
   * de `decisions` ne dit rien d'autre que ce que `decide()` a formule.
   */
  it('le seuil atteint laisse sa trace dans le journal, sans toucher decisions', async () => {
    const h = harnais({ balances: HORS_BANDE, snapshot: veille('200000') });
    await lance(h);

    expect(h.lignes.some((l) => l.includes(DRAWDOWN_ALERT_MARKER) && l.includes('-50.00 %'))).toBe(true);
    const ligne = h.table.get(`${RUN_DATE}|rebalance|false`);
    expect(ligne?.intent.trigger).toBe('CASH_BAND');
    expect(ligne?.intent.reason).not.toContain(DRAWDOWN_ALERT_MARKER);
    expect(ligne?.intent.weightsTarget.USDC.toString()).toBe('0.3');
  });

  it('ecrit la photo du jour, avec ses poids, ses positions et ses benchmarks', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    const result = complete(await lance(h));

    expect(result.snapshot.status).toBe('TO_RECORD');
    const photographie = h.photos.get(RUN_DATE);
    expect(photographie?.totalValueUsdc.toString()).toBe('100000');
    expect(photographie?.positions.BTC?.toString()).toBe('0.8');
    expect(photographie?.weights.USDC.toString()).toBe('0.3');
    expect(Object.keys(photographie?.benchmarks ?? {})).toContain(PORTFOLIO_KEYS.index);
    // Premier run : l'indisponibilite du drawdown s'ecrit par l'absence de la cle.
    expect(result.drawdown.status).toBe('UNAVAILABLE');
    expect(Object.keys(photographie?.benchmarks ?? {})).not.toContain(PORTFOLIO_KEYS.drawdown);
  });

  /*
   * Le second run est reellement lance, comme pour `decisions`. La difference
   * est que `snapshots` a une cle primaire qui **remplace** : ce n'est donc pas
   * la base qui tient l'unicite de la photo mais la regle d'anteriorite, et
   * c'est l'indice de croissance — non idempotent par multiplication — qu'elle
   * protege.
   */
  it('deux runs le meme jour n’ecrivent qu’une photo, et n’avancent pas l’indice', async () => {
    const h = harnais({ balances: HORS_BANDE, snapshot: veille('100000') });

    const premier = complete(await lance(h));
    const second = complete(await lance(h));

    expect(h.appels.filter((a) => a === 'recordSnapshot')).toHaveLength(1);
    expect(h.photos.size).toBe(2);
    expect(premier.snapshot.status).toBe('TO_RECORD');
    expect(second.snapshot).toMatchObject({ status: 'SKIPPED', code: 'ALREADY_SNAPSHOTTED' });
    // Le meme chiffre aux deux runs : l'alerte ne peut pas basculer entre eux.
    expect(premier.drawdown.status === 'COMPUTED' && premier.drawdown.drawdown.toString()).toBe('0');
    expect(second.drawdown.status === 'COMPUTED' && second.drawdown.drawdown.toString()).toBe('0');
  });

  it('le lendemain chaine sa photo sur la veille, avec sa propre fenetre de flux', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    const lendemain: Harnais = {
      ...h,
      clock: { today: () => '2026-09-13', instant: () => new Date('2026-09-13T07:00:00.000Z') },
    };
    const result = complete(await lance(lendemain));

    expect(h.photos.size).toBe(2);
    expect(result.drawdown.status).toBe('COMPUTED');
    /*
     * Trois appels pour deux runs : le premier n'a demande que la fenetre de
     * carence, le second y a ajoute celle du chainage, qui part de l'horodatage
     * de la photo precedente et non de sept jours en arriere. Depuis CV15, c'est
     * la reconciliation qui la lit, **avant** la carence, et le chainage reprend
     * sa lecture au lieu d'en faire une seconde.
     */
    expect(h.appels.filter((a) => a === 'recentCashFlows')).toHaveLength(3);
    expect(h.depuis.map((d) => d.toISOString())).toEqual([
      '2026-09-05T00:00:00.000Z',
      '2026-09-12T07:00:00.000Z',
      '2026-09-06T00:00:00.000Z',
    ]);
  });
});

/** La veille, avec le palier que le run precedent a signale. */
function veilleSignalee(total: string, palier: string): SnapshotRecord {
  const base = veille(total);
  return { ...base, benchmarks: { ...base.benchmarks, [PORTFOLIO_KEYS.signaledTier]: new Decimal(palier) } };
}

describe('epic #122 — le palier signale se porte d’un jour a l’autre (D4)', () => {
  /*
   * Un run abandonne a DECIDE a deja calcule et pousse l'alerte, mais n'ecrit
   * aucune photo : le suivant relit la meme photo de la veille et re-signale.
   */
  it('un run abandonne a DECIDE ne pose pas le palier : le suivant re-signale', async () => {
    const nonFini: CashFlowRecord = {
      ...flux('2026-09-10', '1'),
      amount: new Decimal(Number.NaN) as UsdcAmount,
    };
    const abandonne = harnais({ balances: HORS_BANDE, snapshot: veille('200000'), cashFlows: [nonFini] });
    expect((await lance(abandonne)).status).toBe('ABORTED');
    expect(evenements(abandonne)).toEqual(['DRAWDOWN', 'RUN_ABORTED']);
    expect(abandonne.photos.has(RUN_DATE)).toBe(false);

    const suivant = harnais({ balances: HORS_BANDE, snapshot: abandonne.photos.get(PRICED_ON) });
    const result = complete(await lance(suivant));

    expect(result.drawdownAlert.status).toBe('ACTIVE');
    expect(evenements(suivant)).toContain('DRAWDOWN');
    expect(suivant.photos.get(RUN_DATE)?.benchmarks[PORTFOLIO_KEYS.signaledTier]?.toFixed()).toBe('-0.45');
  });

  it('une panne sur recordSnapshot ne pose pas le palier : le suivant re-signale', async () => {
    const enPanne = harnais({ balances: HORS_BANDE, snapshot: veille('200000'), panne: 'recordSnapshot' });
    await expect(lance(enPanne)).rejects.toThrow(PANNE);
    expect(enPanne.photos.has(RUN_DATE)).toBe(false);

    const suivant = harnais({ balances: HORS_BANDE, snapshot: enPanne.photos.get(PRICED_ON) });
    const result = complete(await lance(suivant));

    expect(result.drawdownAlert.status).toBe('ACTIVE');
    expect(evenements(suivant)).toContain('DRAWDOWN');
    expect(suivant.photos.get(RUN_DATE)?.benchmarks[PORTFOLIO_KEYS.signaledTier]?.toFixed()).toBe('-0.45');
  });

  it('sous le seuil et deja signale : ni evenement DRAWDOWN ni marqueur dans le journal', async () => {
    const h = harnais({ balances: HORS_BANDE, snapshot: veilleSignalee('140000', '-0.25') });
    const result = complete(await lance(h));

    expect(result.drawdownAlert.status).toBe('SIGNALED');
    expect(evenements(h)).not.toContain('DRAWDOWN');
    expect(h.lignes.some((l) => l.includes(DRAWDOWN_ALERT_MARKER))).toBe(false);
    // L'etat est reporte tel quel dans la photo du jour.
    expect(h.photos.get(RUN_DATE)?.benchmarks[PORTFOLIO_KEYS.signaledTier]?.toFixed()).toBe('-0.25');
  });

  it('la decision de production est la meme un jour d’alerte et un jour deja signale', async () => {
    const alerte = harnais({ balances: HORS_BANDE, snapshot: veille('140000') });
    const signale = harnais({ balances: HORS_BANDE, snapshot: veilleSignalee('140000', '-0.25') });
    const jourAlerte = complete(await lance(alerte));
    const jourSignale = complete(await lance(signale));

    expect(jourAlerte.drawdownAlert.status).toBe('ACTIVE');
    expect(jourSignale.drawdownAlert.status).toBe('SIGNALED');
    const decisions = (r: typeof jourAlerte) => r.outcomes.map((o) => [o.strategy, o.isShadow, o.intent, o.verdict]);
    expect(decisions(jourSignale)).toEqual(decisions(jourAlerte));
    expect(jourSignale.outcomes.find((o) => !o.isShadow)?.intent.trigger).toBe('CASH_BAND');
    expect([...signale.table.keys()]).toEqual([...alerte.table.keys()]);
  });
});

/**
 * Un portefeuille a la cible (40 / 30 / 30) pour une valeur totale entiere, aux cours
 * du harnais (BTC 50 000, ETH 2 500). Il ne decide rien et ne reequilibre rien : seul le
 * recul d'un jour a l'autre fait varier les pushes, pas la production.
 */
function alaCible(total: string): readonly AssetBalance[] {
  const t = new Decimal(total);
  return [
    solde('BTC', t.times('0.4').div(50000).toFixed()),
    solde('ETH', t.times('0.3').div(2500).toFixed()),
    solde('USDC', t.times('0.3').toFixed()),
  ];
}

/**
 * La photo de la veille, reposee sur le sommet du premier jour : aux positions du jour (sans
 * cela le run resynchronise sur divergence), a la valeur de J1 et a l'indice 1. Le recul du jour
 * vaut alors exactement `total / 100000 - 1`, sans l'arrondi d'une chaine de quotients : seul
 * l'etat des paliers, que la photo porte tel quel, vient de la veille.
 */
function auSommet(photo: SnapshotRecord, balances: readonly AssetBalance[]): SnapshotRecord {
  const positions: Record<string, Quantity> = {};
  for (const b of balances) positions[b.currency] = b.available;
  return {
    ...photo,
    positions,
    totalValueUsdc: new Decimal('100000') as UsdcAmount,
    benchmarks: { ...photo.benchmarks, [PORTFOLIO_KEYS.index]: new Decimal('1'), [PORTFOLIO_KEYS.peak]: new Decimal('1') },
  };
}

/** Un jour de l'exemple de l'epic : la date, la valeur totale du portefeuille, et ce que l'operateur doit voir. */
interface JourEpic {
  readonly nom: string;
  readonly date: string;
  readonly total: string;
  /** Titre du push DRAWDOWN du jour, `undefined` si aucun. */
  readonly titre?: string;
  /** Le corps du push, ligne du palier precedent comprise. */
  readonly precedent?: string;
  /** Palier ecrit dans la photo, `undefined` : aucune cle. */
  readonly palier?: string;
  readonly statut: 'ACTIVE' | 'SIGNALED' | 'INACTIVE';
}

describe('epic #122 — l’exemple jour par jour : la colonne « Push » (J1 a J11)', () => {
  const T0 = '100000';
  const JOURS: readonly JourEpic[] = [
    { nom: 'J1', date: '2026-09-01', total: T0, statut: 'INACTIVE' },
    { nom: 'J2', date: '2026-09-02', total: '75010', statut: 'INACTIVE' },
    {
      nom: 'J3',
      date: '2026-09-03',
      total: '75000',
      statut: 'ACTIVE',
      titre: 'drawdown au seuil, reequilibrages maintenus',
      palier: '-0.25',
    },
    { nom: 'J4', date: '2026-09-04', total: '73830', statut: 'SIGNALED', palier: '-0.25' },
    {
      nom: 'J5',
      date: '2026-09-05',
      total: '65000',
      statut: 'ACTIVE',
      titre: 'drawdown au palier -35 %, reequilibrages maintenus',
      precedent: 'Palier precedent signale : -25 %.',
      palier: '-0.35',
    },
    { nom: 'J6', date: '2026-09-06', total: '70000', statut: 'SIGNALED', palier: '-0.35' },
    { nom: 'J7', date: '2026-09-07', total: '64000', statut: 'SIGNALED', palier: '-0.35' },
    // J8 : recul indisponible, traite a part (aucune photo n'est ecrite).
    { nom: 'J9', date: '2026-09-09', total: '76000', statut: 'INACTIVE' },
    {
      nom: 'J10',
      date: '2026-09-10',
      total: '53000',
      statut: 'ACTIVE',
      titre: 'drawdown au palier -45 %, reequilibrages maintenus',
      palier: '-0.45',
    },
    {
      nom: 'J11',
      date: '2026-09-11',
      total: '45000',
      statut: 'ACTIVE',
      titre: 'drawdown au palier -55 %, reequilibrages maintenus',
      precedent: 'Palier precedent signale : -45 %.',
      palier: '-0.55',
    },
  ];

  /** Le harnais d'un jour, chaine sur la photo qu'on lui donne. */
  function jour(date: string, total: string, veille: SnapshotRecord | undefined, sansIndice = false): Harnais {
    const balances = alaCible(total);
    if (veille === undefined) return harnais({ balances, runDate: date });
    const reposee = auSommet(veille, balances);
    const snapshot = sansIndice
      ? { ...reposee, benchmarks: Object.fromEntries(Object.entries(reposee.benchmarks).filter(([cle]) => cle !== PORTFOLIO_KEYS.index)) }
      : reposee;
    return harnais({ balances, runDate: date, snapshot });
  }

  function verifie(j: JourEpic, h: Harnais, result: ReturnType<typeof complete>): void {
    expect(result.drawdownAlert.status, j.nom).toBe(j.statut);
    expect(evenements(h), j.nom).toEqual(j.titre === undefined ? [] : ['DRAWDOWN']);
    expect(
      h.lignes.some((l) => l.includes(DRAWDOWN_ALERT_MARKER)),
      `${j.nom} : le marqueur du journal`,
    ).toBe(j.titre !== undefined);
    const push = h.pushes[0]?.payload;
    if (j.titre !== undefined) {
      expect(push?.title, j.nom).toBe(`Ubac ${j.date} — ${j.titre}`);
      const lignes = push?.message.split('\n') ?? [];
      expect(lignes.at(-1) === j.precedent, `${j.nom} : la ligne du palier precedent`).toBe(j.precedent !== undefined);
      if (j.precedent === undefined) expect(push?.message, j.nom).not.toContain('Palier precedent');
    }
    expect(h.photos.get(j.date)?.benchmarks[PORTFOLIO_KEYS.signaledTier]?.toFixed(), j.nom).toBe(j.palier);
  }

  it('reproduit la colonne « Push » de l’epic, run par run', async () => {
    let veille: SnapshotRecord | undefined;
    let avantJ8: SnapshotRecord | undefined;
    for (const j of JOURS) {
      if (j.nom === 'J9') {
        /*
         * J8 : recul indisponible. L'indice de la veille est illisible, donc aucune photo n'est
         * ecrite (D5) et J9 chaine sur celle de J7, qui reste la tete de la base.
         * Cette suite montre le tableau de l'epic, pas D5 : J9 est au-dessus du seuil, il
         * rearme de toute facon. Le fait que J8 n'ecrit rien est verifie ci-dessous
         * (`photos.has`) et dans `snapshot.test.ts` (« D5 — une indisponibilite… »).
         */
        const h8 = jour('2026-09-08', '64000', veille, true);
        const j8 = complete(await lance(h8));
        expect(j8.drawdown.status, 'J8').toBe('UNAVAILABLE');
        expect(j8.drawdownAlert.status, 'J8').toBe('INACTIVE');
        expect(evenements(h8), 'J8').toEqual([]);
        expect(h8.lignes.some((l) => l.includes(DRAWDOWN_ALERT_MARKER)), 'J8').toBe(false);
        expect(h8.photos.has('2026-09-08'), 'J8').toBe(false);
        avantJ8 = veille;
      }
      if (j.nom === 'J10') {
        // Le second run du meme jour : meme harnais, donc meme photo et meme journal des pushes.
        const h = jour(j.date, j.total, veille);
        const premier = complete(await lance(h));
        verifie(j, h, premier);
        const pushesDuPremier = h.pushes.length;
        const second = complete(await lance(h));

        // J10 bis : aucun second push DRAWDOWN, et la meme alerte relue.
        expect(h.pushes, 'J10 bis').toHaveLength(pushesDuPremier);
        expect(premier.drawdownAlert).toMatchObject({ status: 'ACTIVE', sameDayReread: false });
        expect(second.drawdownAlert).toMatchObject({ status: 'ACTIVE', sameDayReread: true });
        const { sameDayReread: _a, ...alertePremier } = premier.drawdownAlert as Extract<DrawdownAlert, { status: 'ACTIVE' }>;
        const { sameDayReread: _b, ...alerteSecond } = second.drawdownAlert as Extract<DrawdownAlert, { status: 'ACTIVE' }>;
        expect(alerteSecond).toEqual(alertePremier);
        expect(h.photos.get(j.date)?.benchmarks[PORTFOLIO_KEYS.signaledTier]?.toFixed(), 'J10 bis').toBe('-0.45');
        veille = h.photos.get(j.date);
        continue;
      }
      const h = jour(j.date, j.total, j.nom === 'J9' ? avantJ8 : veille);
      const result = complete(await lance(h));
      verifie(j, h, result);
      veille = h.photos.get(j.date);
    }
  });

  it('J1 : le premier run n’a pas de recul, et ce n’est pas lu comme 0', async () => {
    const h = jour('2026-09-01', T0, undefined);
    const result = complete(await lance(h));
    expect(result.drawdown.status).toBe('UNAVAILABLE');
    expect(result.drawdownAlert.status).toBe('INACTIVE');
    expect(evenements(h)).toEqual([]);
  });
});

// --- §9, le rapport quotidien ----------------------------------------------

/** Le courrier reellement poste, ou l'echec de la sonde si rien n'est parti. */
function courrier(h: Harnais): BrevoPayload {
  const envoye = h.courriers[0]?.payload;
  if (envoye === undefined) throw new Error('aucun rapport n’a ete poste');
  return envoye;
}

describe('§9 — le rapport quotidien part par Brevo', () => {
  /*
   * **Le piege nomme par le brief.** Un run sans action doit quand meme dire a
   * l'operateur que le systeme a tourne : sans ce courrier, une journee calme ne
   * se distingue pas d'un job qui n'a pas demarre. Le §9 demande d'ailleurs la
   * decision du jour « y compris quand le trigger est NONE ».
   */
  it('part meme sur trigger NONE, et le sujet le dit', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    const result = complete(await lance(h));

    expect(result.outcomes.every((o) => o.intent.trigger === 'NONE')).toBe(true);
    expect(h.courriers).toHaveLength(1);
    expect(courrier(h).subject).toBe(
      `✅ Ubac ${RUN_DATE} — 100000.00 USDC — jour n/d · cumul +0.00 % — aucun declenchement`,
    );
    expect(result.report.mail).toEqual({ status: 'SENT', httpStatus: 201 });
  });

  /* Les deux autres sujets : le declenchement, et l'alerte de drawdown, qui s'ajoute a la decision. */
  it('part aussi quand le run declenche, et quand le drawdown est au seuil', async () => {
    const declenche = harnais({ balances: HORS_BANDE });
    await lance(declenche);
    expect(courrier(declenche).subject).toMatch(/^🔄 Ubac .* — CASH_BAND, 2 jambe\(s\)$/u);

    const alerte = harnais({ balances: HORS_BANDE, snapshot: veille('200000') });
    await lance(alerte);
    expect(courrier(alerte).subject).toMatch(/^🚨 Ubac .*ALERTE DRAWDOWN \(recul -50.00 %\) — CASH_BAND, 2 jambe\(s\)$/u);
  });

  it('porte l’expediteur, le destinataire et le tag daily-report du §9', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    const poste = courrier(h);
    expect(poste.sender).toEqual({ email: 'ubac@exemple.test' });
    expect(poste.to).toEqual([{ email: 'operateur@exemple.test' }]);
    expect(poste.tags).toContain(REPORT_TAG);
    expect(h.courriers[0]?.url).toBe('https://api.brevo.com/v3/smtp/email');
  });

  /*
   * Le corps est celui du rendu, et non une seconde mise en forme du run : la
   * sonde lit trois sections que `daily-report.ts` fabrique et que rien d'autre
   * ici ne saurait produire. `test/report/daily-report.test.ts` tient le rendu
   * ligne a ligne ; ce qui est etabli ici est le **branchement**.
   */
  it('poste le rendu du §9, pas une seconde mise en forme', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    const html = courrier(h).htmlContent;
    expect(html).toContain('Distance au prochain declenchement');
    expect(html).toContain('Decision du jour');
    expect(html).toContain('Comparaison');
    expect(html).toContain(`rapport du ${RUN_DATE}`);
    // Le prix vient du dernier jour clos, pas du jour de run.
    expect(html).toContain(`Prix de cloture du ${PRICED_ON}`);
  });

  /*
   * La production n'arme pas le declencheur B (C13), et c'est **la configuration
   * de production** que le rapport confronte aux poids : passer `config.rebalance`
   * tel quel afficherait une bande de ratio que la production n'arbitre pas.
   */
  it('confronte les poids aux bandes de la production, declencheur B desarme', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    const html = courrier(h).htmlContent;
    expect(html).toContain('Bande de cash (A)');
    expect(html).not.toContain('Bande de ratio (B)');
    expect(html).toContain('Declencheur B desarme');
  });

  /*
   * La sonde qui separe reellement `config.rebalance` de la configuration de
   * production. `UBAC_RATIO_BAND_ENABLED` ne decide de rien dans le run — c'est
   * le **nom** de la configuration qui arme B (C13), et `rebalance` ne l'arme
   * pas —, mais elle vit dans `config.rebalance`. Passer celui-ci au rendu
   * afficherait une bande de ratio que la production n'arbitre jamais, avec une
   * distance au declenchement qui ne declencherait rien : une information de
   * confiance, et fausse.
   *
   * Sans cette sonde, les deux formes se confondent sur l'environnement par
   * defaut, ou le drapeau vaut deja faux des deux cotes.
   */
  it('ignore UBAC_RATIO_BAND_ENABLED : la production n’arbitre pas le ratio', async () => {
    const h = harnais({ balances: DANS_LA_BANDE, env: { UBAC_RATIO_BAND_ENABLED: 'true' } });
    const result = complete(await lance(h));

    // La variable est bien armee dans la configuration chargee...
    expect(h.config.rebalance.ratioBandEnabled).toBe(true);
    // ...et la production continue de ne pas declencher sur le ratio.
    const production = result.outcomes.find((o) => !o.isShadow);
    expect(production?.strategy).toBe('rebalance');
    // Le rapport suit la production, pas la variable.
    const html = courrier(h).htmlContent;
    expect(html).not.toContain('Bande de ratio (B)');
    expect(html).toContain('Declencheur B desarme');
  });

  /*
   * Le P&L du jour est le quotient de deux indices consecutifs : il demande la
   * photo de la **veille**. Le run la porte dans `previousSnapshot` — relire
   * `latestSnapshot()` apres l'etape 7 rendrait celle d'aujourd'hui, le quotient
   * vaudrait 1 et le rapport annoncerait une journee plate qui n'a pas eu lieu.
   */
  it('lit la photo d’avant le run pour le P&L du jour, pas celle qu’il vient d’ecrire', async () => {
    const h = harnais({ balances: HORS_BANDE, snapshot: veille('100000') });
    const result = complete(await lance(h));

    expect(result.previousSnapshot?.runDate).toBe(PRICED_ON);
    const html = courrier(h).htmlContent;
    expect(html).toContain('P&L jour (TWR)');
    // La note ne parait que sur un P&L indisponible : ici la valeur est rendue.
    expect(html).not.toContain('P&L du jour :');
  });

  /*
   * Au premier run il n'y a pas de veille, et le rendu le **dit** avec son
   * motif plutot que d'afficher un zero : un zero se lirait « journee plate ».
   * C'est le pendant de la sonde precedente — les deux branches de `previous`
   * arrivent bien au courrier.
   */
  it('dit pourquoi il ne sait pas, au premier run, plutot que d’afficher un zero', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    const result = complete(await lance(h));

    expect(result.previousSnapshot).toBeUndefined();
    expect(courrier(h).htmlContent).toContain('aucune photo de reference');
  });

  /*
   * L'ordre des deux canaux : le court d'abord, le long ensuite — et les deux
   * apres la derniere ecriture. Un rapport envoye en cours de route porterait un
   * etat que le run n'aurait finalement pas ecrit.
   */
  /*
   * Les derniers mouvements : un historique court, lu par le run et rendu par le
   * rapport. `test/report/daily-report.test.ts` tient la section ligne a ligne,
   * `test/adapters/db.test.ts` l'ordre et la borne contre Postgres ; ce qui est
   * etabli ici est le branchement, et la panne qui ne coupe pas le run.
   */
  it('porte les derniers flux et ordres lus jusqu’au courrier, en un tableau', async () => {
    const retrait = flux('2026-09-27', '-300', 'retrait vers le compte courant');
    const apport = flux('2026-09-26', '1000', 'virement initial');
    const achat = execute('2026-09-28', 'BUY', 'BTC', '0.01', '41230', '0.25');
    const h = harnais({ balances: DANS_LA_BANDE, mouvements: [retrait, apport], ordresExecutes: [achat] });
    const result = complete(await lance(h));

    expect(result.latestMovements).toEqual({ status: 'READ', cashFlows: [retrait, apport], orders: [achat] });
    const html = courrier(h).htmlContent;
    expect(html).toContain('Derniers mouvements');
    expect(html).toMatch(/>2026-09-28<\/td><td[^>]*>Achat BTC<\/td><td[^>]*>-412\.30 USDC<\/td><td[^>]*>0\.01000000 BTC a 41230\.00 USDC, frais 0\.25 USDC</);
    expect(html).toMatch(/>2026-09-27<\/td><td[^>]*>Retrait<\/td><td[^>]*>-300\.00 USDC<\/td><td[^>]*>retrait vers le compte courant</);
    expect(html).toMatch(/>2026-09-26<\/td><td[^>]*>Apport<\/td><td[^>]*>1000\.00 USDC<\/td><td[^>]*>virement initial</);
  });

  /* Une seule source en panne suffit : un journal sans ses ordres, ou sans ses flux, serait faux sans le dire. */
  for (const panne of ['latestCashFlows', 'latestExecutedOrders'] as const) {
    it(`${panne} en panne ne coupe pas le run : le rapport part et le dit, sans tableau a moitie`, async () => {
      const h = harnais({
        balances: DANS_LA_BANDE,
        panne,
        mouvements: [flux('2026-09-26', '1000', 'virement initial')],
        ordresExecutes: [execute('2026-09-28', 'BUY', 'BTC', '0.01', '41230', '0.25')],
      });
      const result = complete(await lance(h));

      expect(result.latestMovements).toEqual({ status: 'UNREADABLE', reason: PANNE });
      // Tout ce qui suit la lecture a eu lieu : decisions, photo, courrier, ping.
      expect(h.appels).toContain('recordSnapshot');
      expect(result.report.mail.status).toBe('SENT');
      expect(reported(result)).toBe(true);
      const html = courrier(h).htmlContent;
      expect(html).toContain(`Les derniers mouvements n'ont pas pu etre lus : ${PANNE}.`);
      expect(html).not.toContain('virement initial');
      expect(html).not.toContain('Achat BTC');
      expect(h.lignes).toContain(`derniers mouvements non lus : ${PANNE}`);
    });
  }

  it('part apres les alertes, et apres la derniere ecriture', async () => {
    const h = harnais({ balances: HORS_BANDE, snapshot: veille('200000') });
    await lance(h);

    expect(h.appels.indexOf('sendReport')).toBeGreaterThan(h.appels.lastIndexOf('notify'));
    expect(h.appels.indexOf('sendReport')).toBeGreaterThan(h.appels.lastIndexOf('recordSnapshot'));
    expect(h.appels.indexOf('sendReport')).toBeGreaterThan(h.appels.lastIndexOf('recordDecision'));
  });

  /*
   * **La seconde decision du lot.** Un run abandonne n'envoie pas de rapport :
   * le rendu demande un run conclu, l'abandon est deja parti en push urgent, et
   * un courrier dont cinq sections sur six diraient « indisponible » apprendrait
   * a ne plus ouvrir le courrier. Le cas prend une **branche nommee**, qui
   * journalise son motif — il ne se resout pas par l'absence de code.
   */
  it('n’envoie aucun rapport sur un abandon, et dit pourquoi', async () => {
    const h = harnais({ balances: [solde('BTC', '0'), solde('ETH', '0'), solde('USDC', '0')] });
    const result = await lance(h);

    expect(result.status).toBe('ABORTED');
    expect(h.courriers).toEqual([]);
    expect(result.report.mail.status).toBe('SKIPPED');
    expect(h.lignes.some((l) => l.includes('rapport quotidien non envoye'))).toBe(true);
    // Le silence est ferme par l'autre canal, pas par le rapport.
    expect(evenements(h)).toEqual(['RUN_ABORTED']);
  });

  /*
   * Une divergence, elle, n'est plus un abandon depuis Q10 : le run conclut, donc
   * il a un rapport a rendre. Le courrier part comme n'importe quel autre jour —
   * la resynchronisation, elle, s'est deja dite en push `URGENT`.
   */
  it('envoie son rapport un jour de resynchronisation, qui reste un run conclu', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      snapshot: cache({ BTC: qty('0.9'), ETH: qty('12'), USDC: qty('30000') }, '100000'),
    });
    const result = await lance(h);

    expect(result.status).toBe('COMPLETED');
    expect(result.report.mail.status).toBe('SENT');
    expect(h.courriers).toHaveLength(1);
    expect(evenements(h)).toEqual(['RECONCILIATION_DRIFT']);
  });

  it('n’envoie aucun rapport quand une exception echappe au run', async () => {
    const h = harnais({ balances: DANS_LA_BANDE, runDate: '2026-02-30' });

    await expect(lance(h)).rejects.toThrow(DailyRunError);
    expect(h.courriers).toEqual([]);
  });

  /*
   * **Le troisieme point du brief.** Un echec d'envoi ne defait rien : le run
   * garde son statut, ses quatre lignes et sa photo. Mais il n'est pas
   * silencieux — ligne de journal, sort rendu, et code de sortie non nul par
   * `reported`.
   */
  it('un echec d’envoi ne defait rien du run, et ne passe pas en silence', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      courrier: () =>
        Promise.resolve<HttpOutcome>({
          status: 'FAILED',
          failure: { kind: 'REFUS', httpStatus: 401 },
        }),
    });
    const result = complete(await lance(h));

    expect(h.table.size).toBe(4);
    expect(h.photos.has(RUN_DATE)).toBe(true);
    expect(result.report.mail).toEqual({
      status: 'FAILED',
      reason: 'refus du serveur, HTTP 401',
    });
    expect(h.lignes.some((l) => l.includes('rapport quotidien : NON PARTI'))).toBe(true);
    expect(reported(result)).toBe(false);
  });

  /*
   * La garantie « ne rejette jamais » vit dans `mailer.ts`, en un seul endroit.
   * Le run ne l'entoure d'aucun `try` : si elle cedait, le run tomberait apres
   * avoir tout ecrit — exactement ce que ce lot ne doit pas faire.
   */
  it('un transport qui leve ne fait pas tomber le run', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      courrier: () => {
        throw new TypeError('socket fermee');
      },
    });
    const result = complete(await lance(h));

    expect(h.table.size).toBe(4);
    expect(result.report.mail).toEqual({ status: 'FAILED', reason: 'envoi en echec' });
  });

  /*
   * Les deux canaux ne tombent pas ensemble : une panne ntfy n'empeche pas le
   * rapport de partir, et une panne Brevo n'empeche pas l'alerte. Les partager
   * aurait rendu cette propriete invisible.
   */
  it('une panne d’un canal n’emporte pas l’autre', async () => {
    const ntfyMuet = harnais({
      balances: HORS_BANDE,
      snapshot: veille('200000'),
      transport: () =>
        Promise.resolve<HttpOutcome>({
          status: 'FAILED',
          failure: { kind: 'REFUS', httpStatus: 401 },
        }),
    });
    const sansAlerte = complete(await lance(ntfyMuet));
    expect(sansAlerte.report.alerts[0]?.status).toBe('FAILED');
    expect(sansAlerte.report.mail.status).toBe('SENT');

    const brevoMuet = harnais({
      balances: HORS_BANDE,
      snapshot: veille('200000'),
      courrier: () =>
        Promise.resolve<HttpOutcome>({
          status: 'FAILED',
          failure: { kind: 'RESEAU' },
        }),
    });
    const sansRapport = complete(await lance(brevoMuet));
    expect(sansRapport.report.alerts[0]?.status).toBe('SENT');
    expect(sansRapport.report.mail).toEqual({ status: 'FAILED', reason: 'echec reseau' });
  });

  /*
   * Le code de sortie du point d'entree sort de `reported`, et le rapport y
   * entre au meme titre que les alertes : une journee que personne ne lira n'est
   * pas un succes. C'est le seul endroit ou un rapport non parti se voie de
   * l'exterieur — le catalogue des sept evenements du §9 n'a pas d'entree pour
   * lui, et en detourner une dirait quelque chose de faux sur le canal urgent.
   */
  it('un rapport non parti fait un run non reussi, alertes parties ou non', async () => {
    const sain = await lance(harnais({ balances: DANS_LA_BANDE }));
    expect(reported(sain)).toBe(true);

    const muet = await lance(
      harnais({
        balances: DANS_LA_BANDE,
        courrier: () =>
          Promise.resolve<HttpOutcome>({ status: 'FAILED', failure: { kind: 'INCONNU' } }),
      }),
    );
    expect(muet.status).toBe('COMPLETED');
    expect(muet.report.alerts).toEqual([]);
    expect(reported(muet)).toBe(false);
  });
});

// --- §9, les alertes --------------------------------------------------------

/**
 * Un transport qui echoue les `combien` premiers envois, puis accepte. Permet
 * de distinguer « l'alerte suivante part quand meme » de « l'envoi s'arrete a
 * la premiere panne », ce qu'un transport uniformement en echec ne dirait pas.
 */
function transportFaillible(combien: number): HttpSend {
  let restants = combien;
  return () => {
    if (restants > 0) {
      restants -= 1;
      return Promise.resolve<HttpOutcome>({
        status: 'FAILED',
        failure: { kind: 'REFUS', httpStatus: 401 },
      });
    }
    return Promise.resolve<HttpOutcome>({ status: 'OK', httpStatus: 200 });
  };
}

describe('§9 — les alertes push', () => {
  it('ne pousse rien quand le run conclut sans incident', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    const result = await lance(h);

    expect(result.status).toBe('COMPLETED');
    expect(h.pushes).toEqual([]);
    expect(result.report.alerts).toEqual([]);
  });

  /*
   * Un reequilibrage declenche mais refuse par la couche risque ne place rien :
   * `REBALANCE_EXECUTED` ne part que quand un ordre part (E27, sonde plus bas).
   */
  it('ne pousse pas REBALANCE_EXECUTED sur un reequilibrage declenche mais rejete', async () => {
    const h = harnais({ balances: TROP_AMPLE });
    const result = complete(await lance(h));

    expect(result.outcomes.some((o) => o.intent.legs.length > 0)).toBe(true);
    const production = result.outcomes.find((o) => o.strategy === 'rebalance');
    expect(production?.verdict).toEqual({
      status: 'REJECTED',
      rejections: [expect.objectContaining({ code: 'REBALANCE_TOO_LARGE' })],
    });
    expect(evenements(h)).not.toContain('REBALANCE_EXECUTED');
  });

  /*
   * **Une resynchronisation silencieuse serait pire que l'impasse qu'elle
   * remplace** : le run conclurait normalement, la base porterait de nouveaux
   * soldes, et personne ne saurait que le portefeuille a bouge hors du systeme.
   * Le push `URGENT` est ce qui rend le rafraichissement acceptable.
   */
  it('pousse RECONCILIATION_DRIFT sur une resynchronisation, et rien d’autre', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      snapshot: cache({ BTC: qty('0.9'), ETH: qty('12'), USDC: qty('30000') }, '100000'),
    });
    const result = complete(await lance(h));

    expect(result.resync.status).toBe('RESYNCHRONIZED');
    expect(evenements(h)).toEqual(['RECONCILIATION_DRIFT']);
    expect(h.pushes[0]?.payload.priority).toBe(5);
    expect(h.pushes[0]?.payload.message).toContain(RESYNC_MARKER);
    // Le meme texte que la ligne de `decisions` : une seule source, un seul ecart.
    expect(h.table.get(`${RUN_DATE}|rebalance|false`)?.intent.reason).toContain(
      h.pushes[0]?.payload.message ?? 'introuvable',
    );
  });

  /*
   * **La raison d'etre du lot.** Portefeuille vide, valeur totale nulle : le run
   * abandonne a l'etape de valorisation sans rien ecrire, et le §9 ne nomme
   * d'alerte d'abandon que pour la divergence de reconciliation. Sans
   * `RUN_ABORTED`, ce run-la reste muet et la journee est vide en base comme si
   * le job n'avait pas tourne.
   */
  it('pousse RUN_ABORTED sur un portefeuille non valorisable', async () => {
    const h = harnais({ balances: [solde('BTC', '0'), solde('ETH', '0'), solde('USDC', '0')] });
    const result = await lance(h);

    expect(result.status).toBe('ABORTED');
    expect(evenements(h)).toEqual(['RUN_ABORTED']);
    expect(h.pushes[0]?.payload.title).toContain('VALUATION');
    expect(h.pushes[0]?.payload.topic).toBe('ubac-test');
  });

  it('pousse DRAWDOWN quand le seuil du §6 est atteint, sans rien suspendre', async () => {
    const h = harnais({ balances: TROP_AMPLE, snapshot: veilleAmple('200000') });
    const result = complete(await lance(h));

    expect(result.drawdownAlert.status).toBe('ACTIVE');
    /*
     * La production decide normalement : sur ce portefeuille hors bande elle bute
     * sur le plafond (E31) comme l'ombre `rebalance_ab`, et chacun des deux refus
     * a son alerte, le drawdown restant la premiere.
     */
    expect(evenements(h)).toEqual(['DRAWDOWN', 'REBALANCE_TOO_LARGE', 'REBALANCE_TOO_LARGE']);
    expect(h.pushes[0]?.payload.message).toContain(DRAWDOWN_ALERT_MARKER);
    expect(h.table.get(`${RUN_DATE}|rebalance|false`)?.intent.trigger).toBe('CASH_BAND');
    expect(h.pushes[2]?.payload.title).toContain('rebalance_ab (ombre)');
  });

  /*
   * Un abandon posterieur au calcul de la photo connait l'alerte : les deux
   * faits partent, dans l'ordre du catalogue. Sans l'alerte portee par le
   * resultat d'abandon, le drawdown de ce jour-la serait perdu.
   */
  it('pousse le drawdown ET l’abandon quand le run s’arrete apres la photo', async () => {
    const nonFini: CashFlowRecord = {
      ...flux('2026-09-10', '1'),
      amount: new Decimal(Number.NaN) as UsdcAmount,
    };
    const h = harnais({ balances: HORS_BANDE, snapshot: veille('200000'), cashFlows: [nonFini] });
    const result = await lance(h);

    expect(result.status).toBe('ABORTED');
    expect(evenements(h)).toEqual(['DRAWDOWN', 'RUN_ABORTED']);
  });

  /*
   * L'ordre entier : les alertes partent **apres** la derniere ecriture. Une
   * alerte emise en cours de route pourrait partir sur un etat que le run
   * n'aurait finalement pas ecrit.
   */
  it('n’alerte qu’une fois tout ecrit', async () => {
    const h = harnais({ balances: HORS_BANDE, snapshot: veille('200000') });
    await lance(h);

    expect(h.appels.indexOf('notify')).toBeGreaterThan(h.appels.lastIndexOf('recordSnapshot'));
    expect(h.appels.indexOf('notify')).toBeGreaterThan(h.appels.lastIndexOf('recordDecision'));
  });

  /*
   * Le point que le brief demandait de trancher. Une alerte qui echoue ne defait
   * rien : le run garde son statut, ses quatre lignes et sa photo. Mais elle
   * n'est pas silencieuse — elle laisse sa ligne de journal et revient dans le
   * compte rendu, d'ou le point d'entree tire son code de sortie.
   */
  it('une alerte en echec ne defait rien du run, et ne passe pas en silence', async () => {
    const h = harnais({
      balances: TROP_AMPLE,
      snapshot: veilleAmple('200000'),
      transport: () =>
        Promise.resolve<HttpOutcome>({ status: 'FAILED', failure: { kind: 'REFUS', httpStatus: 401 } }),
    });
    const result = complete(await lance(h));

    expect(h.table.size).toBe(4);
    expect(h.photos.has(RUN_DATE)).toBe(true);
    // Les refus par le plafond (E31, production et ombre) echouent de la meme facon, et le disent aussi.
    expect(result.report.alerts).toEqual([
      { status: 'FAILED', event: 'DRAWDOWN', key: CLE, reason: 'refus du serveur, HTTP 401' },
      { status: 'FAILED', event: 'REBALANCE_TOO_LARGE', key: CLE, reason: 'refus du serveur, HTTP 401' },
      { status: 'FAILED', event: 'REBALANCE_TOO_LARGE', key: CLE, reason: 'refus du serveur, HTTP 401' },
    ]);
    expect(h.lignes.some((l) => l.includes('NON PARTIE') && l.includes('DRAWDOWN'))).toBe(true);
  });

  it('la panne d’une alerte n’emporte pas les suivantes', async () => {
    const nonFini: CashFlowRecord = {
      ...flux('2026-09-10', '1'),
      amount: new Decimal(Number.NaN) as UsdcAmount,
    };
    const h = harnais({
      balances: HORS_BANDE,
      snapshot: veille('200000'),
      cashFlows: [nonFini],
      transport: transportFaillible(1),
    });
    const result = await lance(h);

    expect(evenements(h)).toEqual(['DRAWDOWN', 'RUN_ABORTED']);
    expect(result.report.alerts.map((a) => a.status)).toEqual(['FAILED', 'SENT']);
  });

  /*
   * Le code de sortie du point d'entree sort de `reported`, et les trois cas
   * sont sondes separement : un run muet vaut 1 comme un abandon, parce qu'un
   * evenement que personne ne verra n'est pas un succes.
   */
  it('un run conclu dont les alertes sont parties est le seul cas rendu comme reussi', async () => {
    const sain = await lance(harnais({ balances: DANS_LA_BANDE }));
    expect(reported(sain)).toBe(true);

    const alerte = await lance(harnais({ balances: HORS_BANDE, snapshot: veille('200000') }));
    expect(reported(alerte)).toBe(true);

    const muet = await lance(
      harnais({
        balances: HORS_BANDE,
        snapshot: veille('200000'),
        transport: () =>
          Promise.resolve<HttpOutcome>({
            status: 'FAILED',
            failure: { kind: 'REFUS', httpStatus: 401 },
          }),
      }),
    );
    expect(muet.status).toBe('COMPLETED');
    expect(reported(muet)).toBe(false);

    const abandonne = await lance(
      harnais({ balances: [solde('BTC', '0'), solde('ETH', '0'), solde('USDC', '0')] }),
    );
    expect(reported(abandonne)).toBe(false);
  });

  /*
   * La garantie « ne rejette jamais » vit dans `notifier.ts`, en un seul
   * endroit. Le run ne l'entoure d'aucun `try` : si elle cedait, le run
   * tomberait apres avoir tout ecrit.
   */
  it('un transport qui leve ne fait pas tomber le run', async () => {
    const h = harnais({
      balances: TROP_AMPLE,
      snapshot: veilleAmple('200000'),
      transport: () => {
        throw new TypeError('socket fermee');
      },
    });
    const result = complete(await lance(h));

    expect(h.table.size).toBe(4);
    expect(result.report.alerts).toEqual([
      { status: 'FAILED', event: 'DRAWDOWN', key: CLE, reason: 'transport en echec' },
      { status: 'FAILED', event: 'REBALANCE_TOO_LARGE', key: CLE, reason: 'transport en echec' },
      { status: 'FAILED', event: 'REBALANCE_TOO_LARGE', key: CLE, reason: 'transport en echec' },
    ]);
  });

  /*
   * Une exception alerte puis **continue** : `JOB_FAILED` part, et l'erreur
   * remonte telle quelle jusqu'au point d'entree, qui sort en 1. Alerter n'est
   * pas rattraper — un run qui avalerait son exception rendrait un succes.
   */
  it('pousse JOB_FAILED sur une exception, puis releve l’erreur', async () => {
    const h = harnais({ balances: DANS_LA_BANDE, runDate: '2026-02-30' });

    await expect(lance(h)).rejects.toThrow(DailyRunError);
    expect(evenements(h)).toEqual(['JOB_FAILED']);
    expect(h.pushes[0]?.payload.message).toContain('2026-02-30');
    expect(h.table.size).toBe(0);
  });

  it('n’avale pas l’exception quand l’alerte elle-meme echoue', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      runDate: '2026-02-30',
      transport: () => {
        throw new TypeError('socket fermee');
      },
    });

    await expect(lance(h)).rejects.toThrow(DailyRunError);
    expect(evenements(h)).toEqual(['JOB_FAILED']);
  });
});

/**
 * Le ping de fin de run, §9. **Trois fins, trois sondes**, et la troisieme est
 * celle qui compte : ce n'est pas l'envoi d'un ping qu'elle verifie, c'est son
 * absence.
 *
 * Les corps sont relus tels quels, marqueur compris. Ce que `RUN_MARKER` vaut
 * n'est jamais recopie ici — la constante est importee — parce que deux
 * litteraux divergent et que celui qui n'a pas de sonde gagne.
 */
describe('§9 — le ping du healthcheck', () => {
  /*
   * Le ping est en **toute** derniere position, et le rapport en fait partie :
   * `pulseOf` rapporte le sort des deux canaux, donc pinguer avant l'envoi
   * Brevo reviendrait a affirmer « tout est rendu » sans l'avoir seulement
   * tente. La seule facon de dire qu'un rapport n'est pas parti est d'avoir
   * essaye de l'envoyer d'abord — d'ou l'ordre sonde ici cran par cran.
   */
  it('pingue en dernier, apres le rapport, apres la derniere alerte et apres la derniere ecriture', async () => {
    const h = harnais({ balances: HORS_BANDE, snapshot: veille('200000') });
    await lance(h);

    expect(h.appels[h.appels.length - 1]).toBe('ping');
    expect(h.appels.lastIndexOf('recordSnapshot')).toBeLessThan(h.appels.indexOf('ping'));
    expect(h.appels.lastIndexOf('notify')).toBeLessThan(h.appels.indexOf('ping'));
    expect(h.appels.lastIndexOf('sendReport')).toBeLessThan(h.appels.indexOf('ping'));
  });

  it('un run conclu pingue avec le marqueur, et dit ce qui aide a investiguer', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    const result = await lance(h);

    expect(h.pings).toHaveLength(1);
    expect(corpsDuPing(h)).toContain(RUN_MARKER);
    expect(corpsDuPing(h)).toContain(`run_date=${RUN_DATE}`);
    expect(corpsDuPing(h)).toContain(`git_sha=${GIT_SHA}`);
    expect(corpsDuPing(h)).toContain('decisions=4');
    expect(result.report.ping).toEqual({ status: 'PINGED', marked: true });
  });

  /*
   * L'abandon pingue, et c'est la moitie de la regle qu'on oublie : le job a
   * tourne, il n'a simplement pas abouti. Sans marqueur, updown.io le lit DOWN
   * — donc exactement comme un job mort, ce qui est la lecture voulue — mais le
   * corps, lui, dit laquelle des deux pannes a eu lieu.
   */
  it('un run abandonne pingue SANS le marqueur, et nomme l’etape et le code', async () => {
    const h = harnais({ balances: [solde('BTC', '0'), solde('ETH', '0'), solde('USDC', '0')] });
    const result = await lance(h);

    expect(h.pings).toHaveLength(1);
    expect(corpsDuPing(h)).not.toContain(RUN_MARKER);
    expect(corpsDuPing(h)).toContain('etape=VALUATION');
    expect(corpsDuPing(h)).toContain('code=NON_POSITIVE_VALUE');
    expect(result.report.ping).toEqual({ status: 'PINGED', marked: false });
  });

  /*
   * **La sonde la plus importante du lot.** Un ping d'echec est une affirmation
   * — « j'ai tourne, je n'ai pas abouti » — et la formuler suppose que le code a
   * survecu assez loin pour la decider. Une exception n'offre pas cette
   * garantie : c'est l'absence de ping qui doit parler.
   *
   * Les deux alertes partent quand meme, elles : le canal court et la
   * surveillance d'absence ne se remplacent pas.
   */
  it('une exception ne pingue PAS, meme en echec', async () => {
    const h = harnais({ balances: DANS_LA_BANDE, runDate: '2026-02-30' });

    await expect(lance(h)).rejects.toThrow(DailyRunError);
    expect(h.pings).toEqual([]);
    expect(evenements(h)).toEqual(['JOB_FAILED']);
  });

  /*
   * Aucun chemin d'exception ne laisse passer un ping, et « aucun » se sonde en
   * les prenant un par un plutot qu'en croyant la phrase. Trois exceptions
   * levees a trois profondeurs differentes de l'enchainement : avant la
   * premiere lecture, au milieu des lectures, et apres la derniere ecriture —
   * la derniere etant celle qui aurait le plus de raisons de passer, le run
   * ayant alors tout fait.
   */
  it.each(['keyPermissions', 'dailyCandles', 'recordSnapshot'] as const)(
    'aucun ping quand %s leve',
    async (port) => {
      const h = harnais({ balances: DANS_LA_BANDE, panne: port });

      await expect(lance(h)).rejects.toThrow(PANNE);
      expect(h.pings).toEqual([]);
    },
  );

  /*
   * La tension du lot, tranchee et sondee. Le run a **conclu** — quatre lignes
   * de `decisions`, sa photo — mais une alerte n'est pas partie. Le ping part
   * sans marqueur : la panne d'une alerte est exactement la panne qu'aucune
   * alerte ne peut signaler, et le healthcheck est le seul canal restant qui ne
   * depende pas de ntfy.
   *
   * L'etat porte son propre nom, `RUN_NON_RENDU`, et non celui d'un abandon :
   * le travail est fait, et un corps qui pretendrait le contraire enverrait
   * l'operateur chercher une panne qui n'existe pas.
   */
  it('un run conclu dont une alerte n’est pas partie pingue SANS le marqueur', async () => {
    const h = harnais({
      balances: HORS_BANDE,
      snapshot: veille('200000'),
      transport: transportFaillible(1),
    });
    const result = complete(await lance(h));

    expect(h.table.size).toBe(4);
    expect(corpsDuPing(h)).not.toContain(RUN_MARKER);
    expect(corpsDuPing(h)).toContain('RUN_NON_RENDU');
    expect(corpsDuPing(h)).toContain('alertes_non_parties=1');
    // Le rapport, lui, est bien parti : le corps doit dire laquelle des deux
    // pannes a eu lieu, pas seulement qu'il y en a eu une.
    expect(corpsDuPing(h)).toContain('rapport_non_parti=non');
    expect(result.report.ping.marked).toBe(false);
  });

  /*
   * **Le cas que la greffe en deux fois avait failli laisser passer.** Aucune
   * alerte perdue — il n'y en a meme aucune a envoyer — et pourtant le run n'a
   * pas rendu compte : Brevo a refuse. Le motif est exactement celui de
   * l'alerte perdue, mot pour mot : la panne d'un canal est la panne que ce
   * canal ne peut pas signaler, et le catalogue des sept evenements du §9 n'a
   * pas d'entree pour « rapport non envoye ».
   *
   * Sans cette sonde, un echec Brevo pingait **avec** le marqueur pendant que
   * `reported` valait faux : updown lisait `UP`, le declencheur lisait 1, et
   * les deux verdicts portaient sur le meme run.
   */
  it('un run conclu dont le rapport n’est pas parti pingue SANS le marqueur', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      courrier: () =>
        Promise.resolve<HttpOutcome>({
          status: 'FAILED',
          failure: { kind: 'REFUS', httpStatus: 401 },
        }),
    });
    const result = complete(await lance(h));

    expect(h.table.size).toBe(4);
    expect(result.report.alerts).toEqual([]);
    expect(corpsDuPing(h)).not.toContain(RUN_MARKER);
    expect(corpsDuPing(h)).toContain('RUN_NON_RENDU');
    expect(corpsDuPing(h)).toContain('alertes_non_parties=0');
    expect(corpsDuPing(h)).toContain('rapport_non_parti=oui');
    expect(result.report.ping.marked).toBe(false);
    expect(reported(result)).toBe(false);
  });

  /*
   * L'autre moitie de la tension : le ping, lui, ne change **rien** au code de
   * sortie. Son absence est deja ce qui fait sonner la surveillance, alors
   * qu'une alerte qui n'est pas partie ne laisse rien derriere elle. Voir
   * `reported` et docs/healthcheck.md §4.
   */
  it('un ping en echec ne defait rien et ne change pas le code de sortie', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      pulse: () =>
        Promise.resolve<HttpOutcome>({
          status: 'FAILED',
          failure: { kind: 'REFUS', httpStatus: 503 },
        }),
    });
    const result = complete(await lance(h));

    expect(h.table.size).toBe(4);
    expect(h.photos.size).toBe(1);
    expect(reported(result)).toBe(true);
    expect(result.report.ping).toEqual({
      status: 'FAILED',
      marked: true,
      reason: 'refus du serveur, HTTP 503',
    });
  });

  /*
   * La garantie « ne rejette jamais » vit dans `healthcheck.ts`, en un seul
   * endroit, et le run ne l'entoure d'aucun `try` : si elle cedait, le run
   * tomberait apres avoir tout ecrit — et apres avoir alerte.
   */
  it('un transport de ping qui leve ne fait pas tomber le run', async () => {
    const h = harnais({
      balances: DANS_LA_BANDE,
      pulse: () => {
        throw new TypeError('socket fermee');
      },
    });
    const result = complete(await lance(h));

    expect(h.table.size).toBe(4);
    expect(result.report.ping).toEqual({
      status: 'FAILED',
      marked: true,
      reason: 'transport en echec',
    });
  });

  /*
   * Un ping qui ne part pas ne doit pas etre muet : sans sa ligne, l'operateur
   * voit updown.io sonner sans pouvoir dire si le job est mort ou si c'est le
   * ping qui n'a pas abouti. Et la ligne ne porte pas l'URL — c'est un secret
   * de fait, qui la connait peut masquer un job mort.
   */
  it('journalise le ping, dans les deux sens, sans jamais citer l’URL', async () => {
    const parti = harnais({ balances: DANS_LA_BANDE });
    await lance(parti);
    expect(parti.lignes.some((l) => l.startsWith('healthcheck : pingue'))).toBe(true);

    const rate = harnais({
      balances: DANS_LA_BANDE,
      pulse: () =>
        Promise.resolve<HttpOutcome>({ status: 'FAILED', failure: { kind: 'RESEAU' } }),
    });
    await lance(rate);
    expect(rate.lignes.some((l) => l.includes('NON PINGUE') && l.includes('echec reseau'))).toBe(
      true,
    );
    expect([...parti.lignes, ...rate.lignes].join('\n')).not.toContain(
      ENV.HEALTHCHECK_URL,
    );
  });
});

// --- §9, la coherence des deux verdicts -------------------------------------

/**
 * **Le code de sortie et le marqueur du ping disent-ils la meme chose.**
 *
 * Ce sont les deux seuls verdicts qu'un run laisse derriere lui, et ils ne se
 * lisent pas au meme endroit : le premier sur la machine, par le declencheur ;
 * le second chez updown.io, qui cherche `RUN_CONCLU` dans le corps. Ils sortent
 * du **meme predicat**, `toutParti`, et cette suite est ce qui interdit qu'ils
 * divergent le jour ou l'un des deux chemins change.
 *
 * Le motif de les tenir ensemble est le meme des deux cotes : la panne d'un
 * canal est exactement la panne que ce canal ne peut pas signaler. Un operateur
 * qui verrait `UP` sur updown et 1 dans son declencheur ne saurait pas lequel
 * croire — et choisirait celui qui l'arrange.
 *
 * L'enumeration est exhaustive sur ce qu'un run peut rendre, et chaque ligne
 * nomme ses deux verdicts a la main plutot que de les deriver l'un de l'autre :
 * une sonde qui comparerait seulement `reported` et `marked` passerait au vert
 * le jour ou les deux tomberaient ensemble sur la mauvaise valeur.
 *
 * La sixieme fin — l'exception — n'a pas de ligne ici : elle ne rend aucun
 * resultat et ne pingue pas du tout, ce que sondent « une exception ne pingue
 * PAS » et « aucun ping quand %s leve ».
 */
describe('§9 — le code de sortie et le marqueur ne divergent pas', () => {
  const refus = (): Promise<HttpOutcome> =>
    Promise.resolve<HttpOutcome>({ status: 'FAILED', failure: { kind: 'REFUS', httpStatus: 401 } });

  /** Un run dont tout part : rien a alerter, rapport accepte. */
  const CONCLU = () => harnais({ balances: DANS_LA_BANDE });
  /** Le rebalancement alerte, et la premiere alerte n'aboutit pas. */
  const ALERTE_PERDUE = () =>
    harnais({ balances: HORS_BANDE, snapshot: veille('200000'), transport: transportFaillible(1) });
  /** Rien a alerter, mais Brevo refuse. */
  const RAPPORT_PERDU = () => harnais({ balances: DANS_LA_BANDE, courrier: refus });
  /** Les deux canaux muets sur le meme run. */
  const LES_DEUX_PERDUS = () =>
    harnais({
      balances: HORS_BANDE,
      snapshot: veille('200000'),
      transport: transportFaillible(1),
      courrier: refus,
    });
  /** Valorisation impossible : le run rend avant d'ecrire quoi que ce soit. */
  const ABANDON = () =>
    harnais({ balances: [solde('BTC', '0'), solde('ETH', '0'), solde('USDC', '0')] });
  /** Tout part, sauf le ping lui-meme — le seul echec qui ne compte dans aucun des deux. */
  const PING_PERDU = () => harnais({ balances: DANS_LA_BANDE, pulse: refus });

  it.each([
    ['un run conclu et entierement rendu', CONCLU, true, true],
    ['un run conclu dont une alerte n’est pas partie', ALERTE_PERDUE, false, false],
    ['un run conclu dont le rapport n’est pas parti', RAPPORT_PERDU, false, false],
    ['un run conclu dont aucun des deux n’est parti', LES_DEUX_PERDUS, false, false],
    ['un run abandonne', ABANDON, false, false],
    ['un run conclu dont seul le ping n’est pas parti', PING_PERDU, true, true],
  ])(
    '%s : le code de sortie et le marqueur s’accordent',
    async (_cas, scenario, reussi, marque) => {
      const h = scenario();
      const result = await lance(h);

      expect(reported(result)).toBe(reussi);
      expect(result.report.ping.marked).toBe(marque);
      /*
       * Et la meme chose lue sur le corps reellement poste, pas sur le sort
       * rendu : c'est cette chaine-la, et elle seule, qu'updown.io cherche. Un
       * `marked` juste sur un corps faux serait une panne invisible.
       */
      expect(corpsDuPing(h)?.includes(RUN_MARKER)).toBe(marque);
    },
  );

  /*
   * L'invariant, dit une fois pour toutes plutot que ligne par ligne : **tout
   * run qui rend un resultat porte le meme verdict des deux cotes.** C'est la
   * propriete que la fusion des deux predicats achete, et la seule facon de la
   * perdre serait d'ecrire un second predicat quelque part.
   */
  it('quel que soit le run, reported et le marqueur du ping sont le meme booleen', async () => {
    const scenarios = [CONCLU, ALERTE_PERDUE, RAPPORT_PERDU, LES_DEUX_PERDUS, ABANDON, PING_PERDU];

    for (const scenario of scenarios) {
      const h = scenario();
      const result = await lance(h);

      expect(result.report.ping.marked).toBe(reported(result));
    }
  });

  /*
   * Le corps d'un run non rendu nomme **lequel** des deux canaux a manque, et
   * les trois combinaisons se distinguent. Sans cela, l'operateur qui voit
   * sonner updown sait qu'un compte rendu manque mais pas lequel — or une
   * alerte perdue et un courrier perdu n'ont ni la meme cause ni la meme
   * urgence.
   */
  it.each([
    ['une alerte seule', ALERTE_PERDUE, 'alertes_non_parties=1', 'rapport_non_parti=non'],
    ['le rapport seul', RAPPORT_PERDU, 'alertes_non_parties=0', 'rapport_non_parti=oui'],
    ['les deux', LES_DEUX_PERDUS, 'alertes_non_parties=1', 'rapport_non_parti=oui'],
  ])('%s : le corps dit lequel des deux canaux a manque', async (_cas, scenario, ...attendus) => {
    const h = scenario();
    await lance(h);

    expect(corpsDuPing(h)).toContain('RUN_NON_RENDU');
    for (const attendu of attendus) expect(corpsDuPing(h)).toContain(attendu);
  });
});

/**
 * Le canal d'alerte non authentifie se **dit**, tous les jours, dans le journal
 * du run. C'est ce que l'ecart coute : un document se lit une fois, une ligne
 * quotidienne se voit passer, et un ecart qui porte une echeance ne doit pas
 * s'oublier au bout d'une semaine.
 *
 * Une sonde par variante annoncee dans l'en-tete de `NTFY_CANAL_OUVERT_LIGNE`.
 */
describe('la ligne du canal ouvert — §9, ecart assume', () => {
  const ouvert = (scenario: Parameters<typeof harnais>[0] = {}): Harnais =>
    harnais({ ...scenario, env: { NTFY_TOKEN: NTFY_CANAL_OUVERT } });

  it('journalise le canal ouvert, une fois, quand la sentinelle est posee', async () => {
    const h = ouvert({ balances: DANS_LA_BANDE });

    await lance(h);

    expect(h.lignes.filter((ligne) => ligne === NTFY_CANAL_OUVERT_LIGNE)).toHaveLength(1);
  });

  it('ne dit rien quand un jeton est pose', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });

    await lance(h);

    expect(h.lignes).not.toContain(NTFY_CANAL_OUVERT_LIGNE);
  });

  /*
   * **Avant l'etape 1**, donc avant le premier appel de port. Le placer plus
   * loin l'aurait fait dependre de la reponse de Coinbase, et un run qui echoue
   * a sa premiere lecture est precisement celui dont on lit le journal.
   */
  it('le dit avant le premier appel de port', async () => {
    const h = ouvert({ balances: DANS_LA_BANDE });

    await lance(h);

    expect(h.lignes[0]).toBe(NTFY_CANAL_OUVERT_LIGNE);
    expect(h.appels).not.toHaveLength(0);
  });

  /*
   * Les trois profondeurs d'exception du §9, reprises telles quelles : la ligne
   * part meme quand le run leve, y compris a la toute premiere lecture.
   */
  it.each(['keyPermissions', 'dailyCandles', 'recordSnapshot'] as const)(
    'le dit quand meme si %s leve',
    async (port) => {
      const h = ouvert({ balances: DANS_LA_BANDE, panne: port });

      await expect(lance(h)).rejects.toThrow(PANNE);
      expect(h.lignes[0]).toBe(NTFY_CANAL_OUVERT_LIGNE);
    },
  );

  /*
   * Et il publie pour de vrai. Le harnais monte le **vrai** `openNotifier` sur
   * un transport double : un canal ouvert alerte comme un canal authentifie,
   * sinon l'ecart couterait les alertes elles-memes.
   */
  it('alerte comme d’habitude, sans jeton', async () => {
    const h = ouvert({ balances: HORS_BANDE, snapshot: veille('200000') });

    await lance(h);

    expect(h.pushes).not.toHaveLength(0);
    expect(h.pushes[0]?.payload.topic).toBe(ENV.NTFY_TOPIC);
  });
});

// --- §8 etape 6, et le DRY_RUN -----------------------------------------------

/** Cash a 23 % : sous la borne de 24 %, et un retour a la cible de 7 %, sous le plafond (C20). */
const JUSTE_HORS_BANDE: readonly AssetBalance[] = [
  solde('BTC', '0.94'),
  solde('ETH', '12'),
  solde('USDC', '23000'),
];

/** Cash a 23,75 % : deux ventes, BTC puis ETH, 6,25 % a elles deux, sous le plafond (C20). */
const DEUX_JAMBES: readonly AssetBalance[] = [
  solde('BTC', '0.9'),
  solde('ETH', '12.5'),
  solde('USDC', '23750'),
];

function ordresDe(result: DailyRunResult, strategy: string): readonly Order[] {
  const verdict = complete(result).outcomes.find((o) => o.strategy === strategy)?.verdict;
  return verdict?.status === 'ACCEPTED' ? verdict.orders : [];
}

describe('§8 etape 6 — seule la production transmet ses ordres (E18)', () => {
  /*
   * Le ladder, sans ancre, ne peut rien franchir : il rend `ACCEPTED` sans ordre.
   * Les deux autres ombres en ont, et ceux de `rebalance_ab` sont ceux de la
   * production a l'identique, `client_order_id` compris — c'est pourquoi la
   * sonde compte les ordres transmis au lieu de chercher un intrus.
   */
  it('quatre verdicts ACCEPTED, et seuls les ordres de rebalance sont ecrits et places', async () => {
    const h = harnais({ balances: JUSTE_HORS_BANDE, runDate: '2026-10-01' });
    const result = await lance(h);

    expect(complete(result).outcomes.map((o) => o.verdict.status)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED', 'ACCEPTED']);
    expect(ordresDe(result, 'rebalance_ab')).not.toHaveLength(0);
    expect(ordresDe(result, 'dca')).not.toHaveLength(0);
    const production = ordresDe(result, 'rebalance').map((o) => o.clientOrderId);
    expect(h.corps.map((c) => c.client_order_id)).toEqual(production);
    expect([...h.lignesOrdres.keys()]).toEqual(production);
    expect(h.appels.filter((a) => a === 'recordOrder')).toHaveLength(production.length);
    expect(h.corps.map((c) => `${c.side} ${c.product_id}`)).toEqual(['SELL BTC-USDC']);
  });

  it('un verdict REJECTED de la production ne transmet rien', async () => {
    const h = harnais({ balances: TROP_AMPLE });
    const result = complete(await lance(h));

    expect(result.outcomes.find((o) => o.strategy === 'rebalance')?.verdict).toEqual({
      status: 'REJECTED',
      rejections: [expect.objectContaining({ code: 'REBALANCE_TOO_LARGE' })],
    });
    expect(h.appels).not.toContain('placeOrder');
  });
});

describe('§8 etape 6 — l’execution armee (E7, E20, E23, E24, E26)', () => {
  it('ecrit la ligne PENDING rattachee a la decision du jour, puis place au meilleur vendeur a la vente', async () => {
    const h = harnais({ balances: JUSTE_HORS_BANDE, runDate: '2026-10-01' });
    const result = complete(await lance(h));
    const [corps] = h.corps;
    const recorded = result.outcomes.find((o) => o.strategy === 'rebalance')?.recorded;

    expect(h.appels.indexOf('recordOrder')).toBeLessThan(h.appels.indexOf('placeOrder'));
    expect(recorded?.status).toBe('RECORDED');
    expect(h.table.get('2026-10-01|rebalance|false')).toBeDefined();
    expect(corps?.side).toBe('SELL');
    expect(corps?.order_configuration.limit_limit_gtc).toEqual({
      base_size: '0.14',
      limit_price: '50000',
      post_only: true,
    });
    expect(h.lignesOrdres.get(corps?.client_order_id ?? '')).toBe(`PLACED ex-${corps?.client_order_id ?? ''}`);
    expect(result.placements.map((p) => p.kind)).toEqual(['PLACED']);
  });

  it('refuse de demarrer avec une cle qui ne peut pas trader, avant toute autre lecture', async () => {
    const h = harnais({ balances: JUSTE_HORS_BANDE, sansTrade: true });
    await expect(lance(h)).rejects.toThrow(/can_trade vaut false/);

    expect(h.appels.filter((a) => !['keyPermissions', 'ouvrirExecution', 'notify'].includes(a))).toEqual([]);
    expect(evenements(h)).toEqual(['JOB_FAILED']);
  });

  it('un run dont toutes les jambes sont rejetees en post-only a conclu, sans rien replacer', async () => {
    const h = harnais({ balances: JUSTE_HORS_BANDE, runDate: '2026-10-01', rejetes: 'TOUS' });
    const result = await lance(h);

    expect(complete(result).placements.map((p) => p.kind)).toEqual(['REJECTED']);
    expect([...h.lignesOrdres.values()]).toEqual(['REJECTED']);
    expect(h.appels.filter((a) => a === 'placeOrder')).toHaveLength(1);
    expect(h.lignes.some((l) => l.includes('REJECTED (INVALID_LIMIT_PRICE_POST_ONLY)'))).toBe(true);
    expect(reported(result)).toBe(true);
  });

  it('E24, premiere ligne : rejouer le jour, decision deja ecrite, ne place aucun second ordre', async () => {
    const h = harnais({ balances: JUSTE_HORS_BANDE, runDate: '2026-10-01' });
    await lance(h);
    h.lignesOrdres.clear();
    const rejeu = complete(await lance(h));

    expect(rejeu.outcomes.find((o) => o.strategy === 'rebalance')?.recorded.status).toBe('ALREADY_RECORDED');
    expect(h.appels.filter((a) => a === 'placeOrder')).toHaveLength(1);
    expect(h.appels.filter((a) => a === 'recordOrder')).toHaveLength(1);
    expect(rejeu.placements).toEqual([]);
  });

  it('E24, seconde ligne : une decision neuve dont l’ordre est deja ecrit ne le place pas', async () => {
    const h = harnais({ balances: JUSTE_HORS_BANDE, runDate: '2026-10-01' });
    await lance(h);
    h.table.clear();
    const rejeu = complete(await lance(h));

    expect(rejeu.outcomes.find((o) => o.strategy === 'rebalance')?.recorded.status).toBe('RECORDED');
    expect(h.appels.filter((a) => a === 'placeOrder')).toHaveLength(1);
    expect(rejeu.placements.map((p) => p.kind)).toEqual(['ALREADY_RECORDED']);
  });
});

// --- Le prix au carnet (docs/specs/ubac-prix-au-carnet.md, lot L1) ----------

const cote = (bid: string, ask: string) => ({ kind: 'COTE', bid: price(bid), ask: price(ask) }) as const;
const CARNET_ETH = cote('2499.99', '2500');

describe('§8 etape 5 — le prix de la production est lu au carnet, et valide tel quel', () => {
  it('critere 3 : un jour NONE ne lit pas le carnet', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    expect(h.appels).not.toContain('bestBidAsk');
    expect(h.lignes.some((l) => l.startsWith('carnet'))).toBe(false);
  });

  it('critere 3 : un jour de jambes le lit une fois, avant toute decision ecrite, et le journalise', async () => {
    const h = harnais({ balances: JUSTE_HORS_BANDE, runDate: '2026-10-01' });
    await lance(h);

    expect(h.appels.filter((a) => a === 'bestBidAsk')).toHaveLength(1);
    expect(h.appels.indexOf('bestBidAsk')).toBeLessThan(h.appels.indexOf('recordDecision'));
    expect(h.lignes).toContain('carnet — BTC-USDC bid=49999.99 ask=50000 ; ETH-USDC bid=2499.99 ask=2500');
  });

  it('criteres 5 et 6 : la vente part au meilleur vendeur arrondi au centime superieur, le prix valide est le prix place', async () => {
    const h = harnais({
      balances: JUSTE_HORS_BANDE,
      runDate: '2026-10-01',
      carnet: { BTC: cote('49999.994', '50000.004'), ETH: CARNET_ETH },
    });
    const result = complete(await lance(h));
    const [accepte] = ordresDe(result, 'rebalance');
    const [corps] = h.corps;

    expect(accepte?.limitPrice.toFixed()).toBe('50000.01');
    expect(corps?.order_configuration.limit_limit_gtc.limit_price).toBe(accepte?.limitPrice.toFixed());
    expect(h.table.get('2026-10-01|rebalance|false')?.intent.legs[0]?.limitPrice.toFixed()).toBe('50000.01');
    // La quantite suit le prix valide (montant / limite), arrondie vers le bas au pas.
    expect(accepte?.quantity.toFixed()).toBe(new Decimal('7000').div('50000.01').toFixed());
    expect(corps?.order_configuration.limit_limit_gtc.base_size).toBe('0.13999997');
    // L'ombre ne place rien : sa jambe reste a la cloture, comme le rejeu.
    expect(ordresDe(result, 'rebalance_ab')[0]?.limitPrice.toFixed()).toBe(BTC_CLOSE);
  });

  it('critere 7 : a 2,02 % de la cloture la production est recalculee au mid au lieu d’etre rejetee, a 2 % pile elle ne l’est pas', async () => {
    const recalcule = harnais({
      balances: JUSTE_HORS_BANDE,
      runDate: '2026-10-01',
      carnet: { BTC: cote('51010', '51010.01'), ETH: CARNET_ETH },
    });
    const result = complete(await lance(recalcule));

    expect(result.liveRecompute.status).toBe('RECOMPUTED');
    expect(result.outcomes.map((o) => o.verdict.status).slice(0, 2)).toEqual(['ACCEPTED', 'ACCEPTED']);
    // Au mid, la decision est refaite : ce qui part est ce que la couche risque a accepte, ni plus ni moins.
    expect(ordresDe(result, 'rebalance')).not.toHaveLength(0);
    expect(recalcule.corps.map((c) => c.client_order_id)).toEqual(ordresDe(result, 'rebalance').map((o) => o.clientOrderId));
    expect(recalcule.lignes.some((l) => l.startsWith(`${RECALCUL_AU_MID} : decision de production recalculee sur le mid en direct (BTC +2.0200 %`))).toBe(true);

    const pile = harnais({
      balances: JUSTE_HORS_BANDE,
      runDate: '2026-10-01',
      carnet: { BTC: cote('50999.99', '51000.01'), ETH: CARNET_ETH },
    });
    const sansRecalcul = complete(await lance(pile));

    expect(sansRecalcul.liveRecompute).toEqual({ status: 'NOT_NEEDED' });
    expect(sansRecalcul.outcomes[0]?.verdict.status).toBe('ACCEPTED');
    expect(pile.table.get('2026-10-01|rebalance|false')?.intent.reason).not.toContain(RECALCUL_AU_MID);
    expect(pile.appels.filter((a) => a === 'placeOrder')).toHaveLength(1);
  });

  it.each([
    ['inexploitable pour BTC', { BTC: { kind: 'INEXPLOITABLE', reason: 'best_bid_ask[BTC-USDC] : asks : cote vide' }, ETH: CARNET_ETH } as const, /asks : cote vide/],
    ['illisible', 'PANNE' as const, /lecture du carnet en echec — panne simulee/],
  ])('critere 8 : un carnet %s rejette la production en PRICE_SANITY, et le run conclut', async (_nom, carnet, motif) => {
    const h = harnais({ balances: JUSTE_HORS_BANDE, runDate: '2026-10-01', carnet });
    const result = await lance(h);
    const production = complete(result).outcomes.find((o) => o.strategy === 'rebalance');
    const ecrite = h.table.get('2026-10-01|rebalance|false');

    const rejets = production?.verdict.status === 'REJECTED' ? production.verdict.rejections : [];
    // Illisible, le carnet manque aussi a la petite jambe ETH : elle est rejetee au meme motif.
    expect(new Set(rejets.map((r) => r.code))).toEqual(new Set(['PRICE_SANITY']));
    expect(rejets[0]).toEqual({ code: 'PRICE_SANITY', reason: expect.stringMatching(/^aucun prix de reference pour BTC/) as unknown as string, legIndex: 0 });
    expect(ecrite?.verdict.status).toBe('REJECTED');
    expect(ecrite?.intent.reason).toMatch(motif);
    expect(h.lignes.some((l) => l.startsWith('carnet — BTC-USDC inexploitable') && motif.test(l))).toBe(true);
    expect(h.lignes.some((l) => l.startsWith('rebalance : PRICE_SANITY — aucun prix de reference pour BTC'))).toBe(true);
    expect(courrier(h).htmlContent).toContain('REJECTED:PRICE_SANITY');
    expect(courrier(h).htmlContent).toMatch(motif);
    expect(h.appels).not.toContain('placeOrder');
    expect(corpsDuPing(h)).toContain(RUN_MARKER);
  });
});

// --- D7 : au-dela de 2 % de la cloture, la production se recalcule sur le mid -----

describe('§8 etape 5 — la decision de production se recalcule sur le mid en direct (D7, 2026-11-13)', () => {
  /*
   * L'incident du 2026-11-13 : USDC au-dessus de la bande a la cloture, le marche
   * a perdu 4,6 % (BTC) et 5,3 % (ETH) avant le run.
   */
  const CLOTURES = { BTC: '71369.9', ETH: '2017.36' } as const;
  const INCIDENT: readonly AssetBalance[] = [solde('BTC', '0.5'), solde('ETH', '14'), solde('USDC', '36000')];
  const MIDS_INCIDENT = { BTC: price('68066'), ETH: price('1909.8') };
  const CARNET_INCIDENT = { BTC: cote('68065.99', '68066.01'), ETH: cote('1909.79', '1909.81') };
  const scenarioIncident = (extra: Partial<Scenario> = {}): Scenario => ({
    balances: INCIDENT,
    closes: CLOTURES,
    carnet: CARNET_INCIDENT,
    ...extra,
  });
  const cle = (strategy: string, shadow: boolean, jour = RUN_DATE): string => `${jour}|${strategy}|${String(shadow)}`;
  /** Ce que `decide` rend, appele a la main sur les prix donnes : la reference des montants. */
  const referencePour = (h: Harnais, holdings: Holdings, prices: { BTC: Price; ETH: Price }) => {
    const decision = decideRebalance(
      { holdings, prices, cashFlows: [], lastRatioRebalanceOn: null },
      h.clock,
      { ...h.config.rebalance, strategy: 'rebalance', ratioBandEnabled: false },
    );
    if (decision.status !== 'DECIDED') throw new Error('reference indecidable');
    return decision.intent;
  };
  const AVOIRS_INCIDENT: Holdings = { BTC: qty('0.5'), ETH: qty('14'), USDC: qty('36000') };

  it('l’incident : CASH_BAND recalcule au mid, ACCEPTED, deux ordres au meilleur acheteur, ombre a la cloture', async () => {
    const h = harnais(scenarioIncident());
    const result = complete(await lance(h));
    const prod = h.table.get(cle('rebalance', false));
    const attendu = referencePour(h, AVOIRS_INCIDENT, MIDS_INCIDENT);
    const ombre = h.table.get(cle('rebalance_ab', true));

    expect(result.liveRecompute.status).toBe('RECOMPUTED');
    expect(result.outcomes[0]?.verdict.status).toBe('ACCEPTED');
    expect(prod?.intent.trigger).toBe('CASH_BAND');
    expect(prod?.intent.legs.map((l) => `${l.side} ${l.asset}`)).toEqual(['BUY BTC', 'BUY ETH']);
    // Les montants sont ceux de `decide` au mid ; les prix limites, ceux du carnet.
    expect(prod?.intent.legs.map((l) => l.amount.toFixed())).toEqual(attendu.legs.map((l) => l.amount.toFixed()));
    expect(prod?.intent.legs.map((l) => l.limitPrice.toFixed())).toEqual(['68065.99', '1909.79']);
    expect(h.corps.map((c) => `${c.side} ${c.product_id} ${c.order_configuration.limit_limit_gtc.limit_price}`)).toEqual([
      'BUY BTC-USDC 68065.99',
      'BUY ETH-USDC 1909.79',
    ]);
    // Les poids de la production sont ceux du mid, ceux de l'ombre et du run restent a la cloture.
    expect(prod?.intent.weightsBefore.USDC.toFixed()).toBe(attendu.weightsBefore.USDC.toFixed());
    expect(ombre?.intent.weightsBefore.USDC.toFixed()).toBe(result.weights.USDC.toFixed());
    expect(prod?.intent.weightsBefore.USDC.gt(result.weights.USDC)).toBe(true);
    expect(ombre?.intent.legs.map((l) => l.limitPrice.toFixed())).toEqual(['71369.9', '2017.36']);
    expect(ombre?.intent.reason).not.toContain(RECALCUL_AU_MID);
    // Le marqueur ouvre la ligne de `decisions`, avec les deux ecarts signes et ce que la cloture proposait.
    expect(prod?.intent.reason.startsWith(`${RECALCUL_AU_MID} : decision de production recalculee sur le mid en direct`)).toBe(true);
    expect(prod?.intent.reason).toMatch(/BTC -4\.62\d+ %, ETH -5\.33\d+ % depuis la cloture\) ; a la cloture elle proposait CASH_BAND, 2 jambe\(s\)/);
    // Une seule lecture du carnet, et le meme texte au journal et dans le rapport.
    expect(h.appels.filter((a) => a === 'bestBidAsk')).toHaveLength(1);
    const texte = result.liveRecompute.status === 'RECOMPUTED' ? result.liveRecompute.reason : '';
    expect(h.lignes).toContain(texte);
    expect(prod?.intent.reason.split('\n')[0]).toBe(texte);
    expect(courrier(h).htmlContent).toContain('Decision de production recalculee sur le mid en direct.');
    expect(courrier(h).htmlContent).toContain(texte);
  });

  it('le declencheur est reevalue : USDC revenu dans la bande au mid, la production ne propose rien', async () => {
    const h = harnais({
      balances: [solde('BTC', '0.7'), solde('ETH', '12'), solde('USDC', '35000')],
      carnet: { BTC: cote('54999.99', '55000.01'), ETH: cote('2749.99', '2750.01') },
    });
    const result = complete(await lance(h));
    const prod = h.table.get(cle('rebalance', false));
    const ombre = h.table.get(cle('rebalance_ab', true));

    expect(ombre?.intent.trigger).toBe('CASH_BAND');
    expect(result.liveRecompute.status).toBe('RECOMPUTED');
    expect(prod?.intent.trigger).toBe('NONE');
    expect(prod?.intent.legs).toEqual([]);
    expect(prod?.intent.reason.startsWith(RECALCUL_AU_MID)).toBe(true);
    expect(prod?.intent.reason).toContain('a la cloture elle proposait CASH_BAND, 2 jambe(s)');
    expect(prod?.verdict.status).toBe('ACCEPTED');
    expect(h.appels).not.toContain('recordOrder');
    expect(h.appels).not.toContain('placeOrder');
  });

  it('la borne de 20 % est inclusive : a 20 % pile la production est recalculee, a 20,01 % elle est refusee', async () => {
    const pile = harnais({ balances: JUSTE_HORS_BANDE, runDate: '2026-10-01', carnet: { BTC: cote('59999.99', '60000.01'), ETH: CARNET_ETH } });
    const recalcule = complete(await lance(pile));

    expect(recalcule.liveRecompute.status).toBe('RECOMPUTED');
    expect(recalcule.outcomes[0]?.verdict.status).toBe('ACCEPTED');
    expect(pile.corps.map((c) => c.client_order_id)).toEqual(ordresDe(recalcule, 'rebalance').map((o) => o.clientOrderId));
    expect(pile.corps).not.toHaveLength(0);

    const audela = harnais({ balances: JUSTE_HORS_BANDE, runDate: '2026-10-01', carnet: { BTC: cote('60004.99', '60005.01'), ETH: CARNET_ETH } });
    const refuse = complete(await lance(audela));
    const verdict = refuse.outcomes[0]?.verdict;
    const prod = audela.table.get('2026-10-01|rebalance|false');

    expect(refuse.liveRecompute.status).toBe('REFUSED');
    expect(verdict?.status === 'REJECTED' ? verdict.rejections.map((r) => r.code) : []).toContain('PRICE_SANITY');
    // La decision de la cloture est celle qui s'ecrit, avec le motif du refus devant.
    expect(prod?.intent.trigger).toBe('CASH_BAND');
    expect(prod?.intent.weightsBefore.USDC.toFixed()).toBe(refuse.weights.USDC.toFixed());
    expect(prod?.intent.reason.startsWith(RECALCUL_AU_MID)).toBe(true);
    expect(prod?.intent.reason).toContain('plus de 20 % de la cloture sur BTC');
    expect(audela.appels).not.toContain('placeOrder');
    expect(audela.lignes.some((l) => l.startsWith(`${RECALCUL_AU_MID} : recalcul refuse`))).toBe(true);
    // Un recalcul refuse n'ouvre pas d'encadre : le rejet `PRICE_SANITY` le dit deja.
    expect(courrier(audela).htmlContent).not.toContain('Decision de production recalculee');
  });

  it('un mid inexploitable avec un autre actif a plus de 2 % : refus, PRICE_SANITY, aucun ordre', async () => {
    const h = harnais({
      balances: JUSTE_HORS_BANDE,
      runDate: '2026-10-01',
      carnet: { BTC: cote('52499.99', '52500.01'), ETH: { kind: 'INEXPLOITABLE', reason: 'best_bid_ask[ETH-USDC] : paire absente' } },
    });
    const result = complete(await lance(h));
    const verdict = result.outcomes[0]?.verdict;

    expect(result.liveRecompute.status).toBe('REFUSED');
    expect(result.liveRecompute.status === 'REFUSED' ? result.liveRecompute.reason : '').toContain('mid ETH absent ou invalide');
    expect(verdict?.status === 'REJECTED' ? verdict.rejections.map((r) => r.code) : []).toContain('PRICE_SANITY');
    expect(h.appels).not.toContain('placeOrder');
  });

  it('un jour NONE a la cloture ne lit pas le carnet, meme si le marche a bouge', async () => {
    const h = harnais({
      balances: [solde('BTC', '0.56044'), solde('ETH', '14.8708'), solde('USDC', '30000')],
      carnet: CARNET_INCIDENT,
      closes: CLOTURES,
    });
    const result = complete(await lance(h));

    expect(h.appels).not.toContain('bestBidAsk');
    expect(result.liveRecompute).toEqual({ status: 'NOT_NEEDED' });
  });

  it('le second run du jour : decision deja ecrite, aucun ordre de plus', async () => {
    const h = harnais(scenarioIncident());
    await lance(h);
    const second = complete(await lance(h));

    expect(second.outcomes[0]?.recorded.status).toBe('ALREADY_RECORDED');
    expect(second.liveRecompute.status).toBe('RECOMPUTED');
    expect(h.appels.filter((a) => a === 'placeOrder')).toHaveLength(2);
    expect(second.placements).toEqual([]);
  });

  it('un jour d’ordres en vol : la decision est recalculee et ecrite, rien n’est place', async () => {
    const h = harnais(
      scenarioIncident({
        enAttente: [ligneDeLaVeille({ runDate: RUN_DATE, createdAt: new Date(`${RUN_DATE}T06:00:00.000Z`) })],
        ouverts: [AU_CARNET],
      }),
    );
    const result = complete(await lance(h));
    const prod = h.table.get(cle('rebalance', false));

    expect(result.liveRecompute.status).toBe('RECOMPUTED');
    expect(prod?.intent.reason).toContain(ORDRES_EN_VOL_MARKER);
    expect(prod?.intent.reason).toContain(RECALCUL_AU_MID);
    expect(prod?.intent.legs).toHaveLength(2);
    expect(h.appels).not.toContain('placeOrder');
  });
});

/** Le texte de l'alerte d'un evenement, ou une chaine vide. */
const pousse = (h: Harnais, event: AlertEvent): string => {
  const trouve = h.pushes.find((p) => p.payload.tags[0] === event)?.payload;
  return trouve === undefined ? '' : `${trouve.title}\n${trouve.message}`;
};

describe('E27 et E28 — ce qui est parti se dit, sur l’alerte et dans le rapport', () => {
  const JOUR = { balances: JUSTE_HORS_BANDE, runDate: '2026-10-01' } as const;

  /* Le cas le plus probable : l'ordre est au repos quand le run le relit. Place 1, execute 0 — les confondre rougit ici. */
  it('un ordre au repos : REBALANCE_EXECUTED dit un place et zero execute, le rapport le classe non execute', async () => {
    const h = harnais(JOUR);
    await lance(h);

    expect(evenements(h)).toEqual(['REBALANCE_EXECUTED']);
    expect(pousse(h, 'REBALANCE_EXECUTED')).toContain('1 ordre(s) place(s), 0 execute(s), 0 partiel(s)');
    const texte = courrier(h).htmlContent;
    expect(texte).toMatch(/>Place<\/td><td[^>]*>1</);
    expect(texte).toMatch(/>Non execute<\/td><td[^>]*>1</);
    expect(texte).toMatch(/>Execute<\/td><td[^>]*>0</);
  });

  it('un ordre rempli : un execute, et les frais reels de l’exchange sur l’alerte et le rapport', async () => {
    const h = harnais({ ...JOUR, statut: 'FILLED' });
    await lance(h);

    expect(pousse(h, 'REBALANCE_EXECUTED')).toContain('1 ordre(s) place(s), 1 execute(s), 0 partiel(s)');
    expect(pousse(h, 'REBALANCE_EXECUTED')).toContain('frais reels 1.23 USDC');
    const texte = courrier(h).htmlContent;
    expect(texte).toMatch(/>Execute<\/td><td[^>]*>1</);
    expect(texte).toMatch(/>Frais reels<\/td><td[^>]*>1\.23 USDC</);
  });

  it('un ordre entame : partiel, avec la quantite remplie', async () => {
    const h = harnais({ ...JOUR, statut: 'PARTIEL' });
    await lance(h);

    expect(pousse(h, 'REBALANCE_EXECUTED')).toContain('1 ordre(s) place(s), 0 execute(s), 1 partiel(s)');
    expect(courrier(h).htmlContent).toContain('Partiel (0.05000000)');
  });

  /* Les ordres sont partis : une lecture qui leve ne doit ni faire echouer le run, ni taire l'alerte. */
  it('un statut illisible : le run conclut, l’alerte part, l’ordre est dit non lu', async () => {
    const h = harnais({ ...JOUR, statut: 'PANNE' });
    const result = await lance(h);

    expect(reported(result)).toBe(true);
    expect(pousse(h, 'REBALANCE_EXECUTED')).toContain('1 ordre(s) place(s), 0 execute(s)');
    expect(courrier(h).htmlContent).toMatch(/>Statut non lu<\/td><td[^>]*>1</);
    expect(h.lignes.some((l) => l.includes('statut non lu'))).toBe(true);
  });

  it('toutes les jambes refusees en post-only : aucun ordre parti, aucune alerte', async () => {
    const h = harnais({ ...JOUR, rejetes: 'TOUS' });
    await lance(h);

    expect(evenements(h)).toEqual([]);
    expect(courrier(h).htmlContent).toMatch(/>Rejete \(post-only\)<\/td><td[^>]*>1</);
  });

  it('une jambe refusee pour un autre motif alerte en RISK_REJECTED, sans REBALANCE_EXECUTED', async () => {
    const h = harnais({ ...JOUR, rejetes: 'FONDS' });
    await lance(h);

    expect(evenements(h)).toEqual(['RISK_REJECTED']);
    expect(pousse(h, 'RISK_REJECTED')).toContain('INSUFFICIENT_FUND');
    expect(courrier(h).htmlContent).toMatch(/>Rejete \(autre motif\)<\/td><td[^>]*>1</);
  });

  /* Une exception apres le placement ne doit pas taire l'ordre parti : JOB_FAILED l'accompagne, il ne le remplace pas. */
  it('une panne apres le placement : REBALANCE_EXECUTED part avec JOB_FAILED', async () => {
    const h = harnais({ ...JOUR, panne: 'recordSnapshot' });
    await expect(lance(h)).rejects.toThrow(PANNE);

    expect(evenements(h)).toEqual(['REBALANCE_EXECUTED', 'JOB_FAILED']);
  });

  /*
   * Une panne **pendant** le placement, pas apres : l'issue de la deuxieme jambe
   * ne s'ecrit pas. Les deux jambes sont pourtant parties ; aucune ne doit
   * disparaitre de l'alerte du jour — la premiere surtout, placee et ecrite
   * avant que la seconde ne leve.
   */
  it('une issue non ecrite a la deuxieme jambe : les jambes deja parties atteignent l’alerte', async () => {
    const h = harnais({ balances: DEUX_JAMBES, runDate: '2026-10-01', panne: 'recordPlacement' });
    await expect(lance(h)).rejects.toThrow(PANNE);

    expect(h.appels.filter((a) => a === 'placeOrder')).toHaveLength(2);
    expect(evenements(h)).toEqual(['REBALANCE_EXECUTED', 'JOB_FAILED']);
    expect(pousse(h, 'REBALANCE_EXECUTED')).toContain('2 ordre(s) place(s), 0 execute(s)');
    // Le suivi a lu les deux ordres : l'exchange a ete interroge sur chacun.
    expect(h.appels.filter((a) => a === 'orderStatus')).toHaveLength(2);
  });

  /*
   * Le `finally` de l'etape 6 ne leve jamais : une levee y remplacerait
   * l'exception d'origine et laisserait hors de `parti` des jambes deja parties.
   * Ce qu'il avale part sur stderr, et le statut qu'il n'a pas lu se dit non lu.
   */
  it('un suivi qui leve apres un placement reussi : le run conclut, l’ordre part en alerte, dit non lu', async () => {
    const h = harnais({ ...JOUR, statut: 'MALFORME' });
    const { issue, stderr } = await avecStderr(h);

    expect(issue.status).toBe('fulfilled');
    expect(evenements(h)).toEqual(['REBALANCE_EXECUTED']);
    expect(pousse(h, 'REBALANCE_EXECUTED')).toContain('1 ordre(s) place(s), 0 execute(s)');
    expect(courrier(h).htmlContent).toMatch(/>Statut non lu<\/td><td[^>]*>1</);
    expect(stderr).toContain('suivi interrompu');
  });

  it('un suivi qui leve apres une issue non ecrite : l’exception d’origine remonte, les deux jambes partent', async () => {
    const h = harnais({ balances: DEUX_JAMBES, runDate: '2026-10-01', panne: 'recordPlacement', statut: 'MALFORME' });
    const { issue } = await avecStderr(h);

    expect(issue).toMatchObject({ status: 'rejected', reason: { message: PANNE } });
    expect(evenements(h)).toEqual(['REBALANCE_EXECUTED', 'JOB_FAILED']);
    expect(pousse(h, 'REBALANCE_EXECUTED')).toContain('2 ordre(s) place(s), 0 execute(s)');
  });

  it('un journal qui leve dans le finally : l’exception du placement remonte, pas celle du journal', async () => {
    const h = harnais({ balances: DEUX_JAMBES, runDate: '2026-10-01', panne: 'recordPlacement', journalEnPanne: ' PLACED' });
    const { issue, stderr } = await avecStderr(h);

    expect(issue).toMatchObject({ status: 'rejected', reason: { message: PANNE } });
    expect(pousse(h, 'JOB_FAILED')).toContain(PANNE);
    expect(pousse(h, 'REBALANCE_EXECUTED')).toContain('2 ordre(s) place(s), 0 execute(s)');
    expect(stderr).toContain(JOURNAL_HS);
  });

  it('un run sans ordre n’emet pas REBALANCE_EXECUTED, et son rapport dit que rien n’est parti', async () => {
    const h = harnais({ balances: DANS_LA_BANDE });
    await lance(h);

    expect(evenements(h)).not.toContain('REBALANCE_EXECUTED');
    expect(courrier(h).htmlContent).toContain("Aucun ordre n'est parti aujourd'hui.");
  });
});

/**
 * Une ligne ouverte laissee par le run de la veille, placee et confirmee. Son
 * `run_date` est, sauf surcharge, le jour de son `created_at` : celui du run
 * qui l'a posee.
 */
function ligneDeLaVeille(overrides: Partial<PendingOrderRecord> = {}): PendingOrderRecord {
  const clientOrderId = overrides.clientOrderId ?? 'ubac-veille';
  const createdAt = overrides.createdAt ?? new Date(`${PRICED_ON}T07:00:00.000Z`);
  return {
    clientOrderId,
    decisionId: 'decision-veille',
    runDate: createdAt.toISOString().slice(0, 10),
    exchangeId: `ex-${clientOrderId}`,
    side: 'SELL',
    asset: 'BTC',
    requestedQty: qty('0.14'),
    limitPrice: price('50050'),
    createdAt,
    filledQty: qty('0'),
    filledPrice: null,
    fees: new Decimal('0') as UsdcAmount,
    ...overrides,
  };
}

describe('§7 point 2 — les ordres d’un run precedent prennent leur statut reel (E37, E38)', () => {
  it('ecrit l’issue lue avant toute decision, cinq colonnes et instant du run compris', async () => {
    const h = harnais({ balances: DANS_LA_BANDE, enAttente: [ligneDeLaVeille()], statut: 'FILLED' });
    await lance(h);

    expect(h.transitions).toEqual([
      {
        clientOrderId: 'ubac-veille',
        exchangeId: 'ex-ubac-veille',
        status: 'FILLED',
        filledQty: qty('0.14'),
        filledPrice: price('50050'),
        fees: new Decimal('1.2345'),
        settledAt: new Date(`${RUN_DATE}T07:00:00.000Z`),
      },
    ]);
    const ecrit = h.appels.indexOf('recordTransition');
    expect(h.appels.indexOf('orderStatus')).toBeLessThan(ecrit);
    expect(ecrit).toBeLessThan(h.appels.indexOf('dailyCandles:BTC'));
    expect(ecrit).toBeLessThan(h.appels.indexOf('recordDecision'));
    expect(h.lignes).toContain('ordre ubac-veille : FILLED, 0.14 execute — RECORDED');
  });

  it('un ordre encore ouvert s’ecrit ouvert, sans instant de denouement', async () => {
    const h = harnais({ balances: DANS_LA_BANDE, enAttente: [ligneDeLaVeille()], statut: 'PARTIEL' });
    await lance(h);
    expect(h.transitions.map((t) => [t.status, t.filledQty.toFixed(), t.settledAt])).toEqual([['PARTIAL', '0.05', null]]);
  });

  it('un statut illisible n’ecrit rien, se dit, et ne fait pas tomber le run', async () => {
    const h = harnais({ balances: DANS_LA_BANDE, enAttente: [ligneDeLaVeille()], statut: 'PANNE' });
    const result = await lance(h);

    expect(result.status).toBe('COMPLETED');
    expect(h.appels).not.toContain('recordTransition');
    expect(h.lignes.some((l) => l.startsWith("ordre ubac-veille : INDETERMINABLE, rien d'ecrit"))).toBe(true);
  });
});

/** L'ordre de la veille tel que l'exchange le liste encore : au carnet, rien d'execute. */
const AU_CARNET = ordreOuvert({ clientOrderId: 'ubac-veille', exchangeId: 'ex-ubac-veille', side: 'SELL', quantity: qty('0.14') });

describe('annulation des ordres d’un run precedent et etape 6 — aucun ordre ne s’empile sur un ordre encore ouvert (D5, E36)', () => {
  const JOUR = '2026-10-02';
  /** Hors bande, et l'ordre de la veille pose a `heure` : le run du jour demarre a 07:00:00Z. */
  const veilleA = (heure: string, extra: Partial<Scenario> = {}): Scenario => ({
    balances: JUSTE_HORS_BANDE,
    runDate: JOUR,
    enAttente: [ligneDeLaVeille({ createdAt: new Date(`2026-10-01T${heure}Z`) })],
    ouverts: [AU_CARNET],
    ...extra,
  });
  const production = (h: Harnais) => h.table.get(`${JOUR}|rebalance|false`)?.intent.reason ?? '';

  /*
   * **La sonde du lot** (K4). Le demarrage varie de quelques minutes d'un jour a
   * l'autre : l'ordre de la veille n'a que 23 h 55 au run du jour. Il est d'un
   * `run_date` anterieur, donc annule avant toute decision, et la nouvelle paire
   * part : le reequilibrage ne saute plus un jour sur deux.
   */
  it('a 23 h 55, l’ordre de la veille est annule avant toute decision, puis la nouvelle paire part', async () => {
    const h = harnais(veilleA('07:05:00.000'));
    await lance(h);

    expect(h.appels.filter((a) => a === 'cancelOrders')).toHaveLength(1);
    expect(h.appels.indexOf('cancelOrders')).toBeLessThan(h.appels.indexOf('recordDecision'));
    expect(h.appels.filter((a) => a === 'placeOrder')).toHaveLength(1);
    expect(h.lignes).toContain('annulation ubac-veille : ANNULE');
    expect(production(h)).not.toContain(ORDRES_EN_VOL_MARKER);
  });

  /*
   * Un ordre du **meme** `run_date` n'est jamais annule (cas du 2026-09-28
   * 13:44). Le garde de l'etape 6 le voit encore ouvert : aucune paire ne part
   * par-dessus, et le refus s'ecrit.
   */
  it('un ordre du meme run_date encore ouvert : rien n’est annule, aucun nouvel ordre ne part', async () => {
    const h = harnais({
      ...veilleA('07:05:00.000'),
      enAttente: [ligneDeLaVeille({ runDate: JOUR, createdAt: new Date(`${JOUR}T06:00:00.000Z`) })],
    });
    const result = complete(await lance(h));

    expect(ordresDe(result, 'rebalance')).not.toHaveLength(0);
    expect(h.appels).not.toContain('cancelOrders');
    expect(h.appels).not.toContain('recordOrder');
    expect(h.appels).not.toContain('placeOrder');
    // Le refus s'ecrit, sur la ligne de la production et sur elle seule.
    expect(production(h).startsWith(ORDRES_EN_VOL_MARKER)).toBe(true);
    expect(production(h)).toContain('ubac-veille');
    expect(h.table.get(`${JOUR}|rebalance_ab|true`)?.intent.reason).not.toContain(ORDRES_EN_VOL_MARKER);
    expect(h.lignes).toContain("rebalance : 1 ordre(s) d'un run precedent encore ouvert(s), aucun ordre transmis");
    expect(reported(result)).toBe(true);
  });

  it('une annulation refusee laisse l’ordre ouvert : le run conclut, rien ne part', async () => {
    const h = harnais(veilleA('05:00:00.000', { annulation: 'REFUSEE' }));
    const result = await lance(h);

    expect(reported(result)).toBe(true);
    expect(h.appels).toContain('cancelOrders');
    expect(h.appels).not.toContain('placeOrder');
    expect(h.lignes.some((l) => l.startsWith('annulation ubac-veille : ECHEC — COMMANDER_REJECTED_CANCEL_ORDER'))).toBe(true);
    expect(production(h).startsWith(ORDRES_EN_VOL_MARKER)).toBe(true);
  });

  it('un envoi d’annulation qui leve : le run conclut, sans JOB_FAILED, et rien ne part', async () => {
    const h = harnais(veilleA('05:00:00.000', { annulation: 'PANNE' }));
    const result = await lance(h);

    expect(reported(result)).toBe(true);
    expect(evenements(h)).not.toContain('JOB_FAILED');
    expect(h.appels).not.toContain('placeOrder');
  });

  /* E36 vu du run : l'ordre s'est rempli entre la lecture et l'annulation. Le refus n'est pas une erreur, et l'ordre est ferme. */
  it('un ordre deja denoue au moment de l’annuler n’est pas une erreur du run, et ne retient rien', async () => {
    const h = harnais(veilleA('05:00:00.000', { annulation: 'DEJA_DENOUE' }));
    const result = await lance(h);

    expect(reported(result)).toBe(true);
    expect(evenements(h)).not.toContain('JOB_FAILED');
    expect(h.lignes.some((l) => l.startsWith('annulation ubac-veille : DEJA_DENOUE'))).toBe(true);
    expect(h.appels.filter((a) => a === 'placeOrder')).toHaveLength(1);
  });

  it('en DRY_RUN, l’annulation est journalisee et n’atteint pas l’exchange', async () => {
    const essai = harnais(veilleA('05:00:00.000'));
    await enDryRun(essai);

    expect(essai.appels).not.toContain('cancelOrders');
    expect(essai.lignes).toContain('annulation non envoyee (port journalisant) : ex-ubac-veille');
  });
});

describe('E60 — un jour de resynchronisation refuse d’executer (O6 = 1)', () => {
  /*
   * Hors bande, et une photo de la veille qui diverge : 30 000 USDC en interne
   * contre 23 000 reels. La production rend une jambe acceptee — sans elle, le
   * refus serait tenu par vacuite.
   */
  const RESYNCHRONISE: Scenario = {
    balances: JUSTE_HORS_BANDE,
    snapshot: cache({ BTC: qty('0.9'), ETH: qty('12'), USDC: qty('30000') }, '100000'),
  };
  const LENDEMAIN = '2026-09-13';

  /* **La sonde du lot.** Retirer la condition de refus de l'etape 6 la fait rougir. */
  it('decide, journalise et photographie, mais ne place aucun ordre', async () => {
    const h = harnais(RESYNCHRONISE);
    const result = complete(await lance(h));

    expect(result.resync.status).toBe('RESYNCHRONIZED');
    expect(ordresDe(result, 'rebalance')).toHaveLength(1);
    expect(h.table.size).toBe(LES_QUATRE.length);
    expect(h.photos.get(RUN_DATE)?.positions.USDC?.toString()).toBe('23000');
    for (const effet of ['recordOrder', 'placeOrder', 'recordPlacement']) expect(h.appels, effet).not.toContain(effet);
    expect(result.placements).toEqual([]);
    expect(result.executions).toEqual([]);
    expect(evenements(h)).toEqual(['RECONCILIATION_DRIFT']);
    expect(h.lignes).toContain('rebalance : jour de resynchronisation, aucun ordre transmis (O6)');
    expect(reported(result)).toBe(true);
  });

  /*
   * **Le refus porte son motif** (T6) : dans le texte de `RECONCILIATION_DRIFT`,
   * qui part deja en `URGENT`, et en tete des quatre lignes de `decisions`. Sans
   * seconde alerte : l'evenement est le seul du jour.
   */
  it('dit son refus dans RECONCILIATION_DRIFT et sur les quatre decisions, jamais par omission', async () => {
    const h = harnais(RESYNCHRONISE);
    await lance(h);

    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]?.payload.message).toContain(REFUS_RESYNC);
    const motifs = [...h.table.values()].map((d) => d.intent.reason);
    expect(motifs).toHaveLength(LES_QUATRE.length);
    for (const motif of motifs) expect(motif).toContain(REFUS_RESYNC);
    // La meme phrase dans l'alerte et dans la base : une seule source.
    expect(h.table.get(`${RUN_DATE}|rebalance|false`)?.intent.reason).toContain(h.pushes[0]?.payload.message ?? 'introuvable');
  });

  it('un jour ordinaire ne porte pas la phrase du refus', async () => {
    const h = harnais({ balances: JUSTE_HORS_BANDE });
    await lance(h);

    expect(h.appels.filter((a) => a === 'placeOrder')).toHaveLength(1);
    expect(h.lignes.join('\n')).not.toContain(REFUS_RESYNC);
    for (const decision of h.table.values()) expect(decision.intent.reason).not.toContain(REFUS_RESYNC);
  });

  /*
   * Le refus ne dure qu'un jour : le lendemain repart de la photo reposee aux
   * soldes reels, ne diverge plus, et place sur les **memes** soldes. Sans ce
   * controle, un refus qui se perpetuerait passerait la sonde du jour.
   */
  it('le run du lendemain, sur les memes soldes, place son ordre', async () => {
    const premier = harnais(RESYNCHRONISE);
    await lance(premier);
    const reposee = premier.photos.get(RUN_DATE);
    expect(reposee?.positions.USDC?.toString()).toBe('23000');

    const second = harnais({ balances: JUSTE_HORS_BANDE, snapshot: reposee, runDate: LENDEMAIN });
    const result = complete(await lance(second));

    expect(result.resync.status).toBe('NOT_NEEDED');
    expect(second.appels.filter((a) => a === 'placeOrder')).toHaveLength(1);
    expect(result.placements.map((p) => p.kind)).toEqual(['PLACED']);
    expect(evenements(second)).not.toContain('RECONCILIATION_DRIFT');
  });
});

describe('CV15 — le lendemain d’un apport enregistre, l’alerte se tait et le rapport parle', () => {
  /*
   * La photo d'hier a 07:00 porte 30 000 USDC ; le convoyeur a transfere
   * 2 100 USDC a 18:00 — 7 % de la ligne — et ecrit sa ligne `CONVOYEUR`. Sur
   * `main` avant Y8, ce run poussait `RECONCILIATION_DRIFT` en `URGENT` (K5).
   */
  const HIER = cache({ BTC: qty('0.8'), ETH: qty('12'), USDC: qty('30000') }, '100000');
  const APPORTE: readonly AssetBalance[] = [solde('BTC', '0.8'), solde('ETH', '12'), solde('USDC', '32100')];
  const convoyeur = (montant: string): CashFlowRecord => ({
    ...flux(PRICED_ON, montant, 'convoyage'),
    occurredAt: new Date(`${PRICED_ON}T18:00:00.000Z`),
    origin: 'CONVOYEUR',
  });
  const APPORT: Scenario = { balances: APPORTE, snapshot: HIER, cashFlows: [convoyeur('2100')] };
  /** Le texte tel que le rapport l'imprime : echappe comme tout motif. */
  const imprime = (texte: string): string => texte.replace(/'/g, '&#39;');
  /** L'encadre du rapport, et lui seul : le motif figure aussi dans la colonne « Motif » des decisions. */
  const encadre = (html: string): string => {
    const debut = html.indexOf('Etat interne resynchronise, ecart explique par les flux enregistres.');
    return debut < 0 ? '' : html.slice(debut, html.indexOf('</div>', debut));
  };

  /* **La sonde de CV15**, rouge sur `main` : l'alerte y partait. */
  it('un apport de 7 % enregistre par le convoyeur ne pousse pas RECONCILIATION_DRIFT', async () => {
    const h = harnais(APPORT);
    const result = complete(await lance(h));

    expect(result.resync).toMatchObject({ status: 'RESYNCHRONIZED', explainedByFlows: true });
    expect(evenements(h)).toEqual([]);
    expect(reported(result)).toBe(true);
  });

  /* La resynchronisation, son marqueur et E60 ne changent pas : seul le canal change. */
  it('resynchronise, marque les quatre decisions, et ne place aucun ordre', async () => {
    const h = harnais(APPORT);
    const result = complete(await lance(h));

    expect(h.photos.get(RUN_DATE)?.positions.USDC?.toString()).toBe('32100');
    const motifs = [...h.table.values()].map((d) => d.intent.reason);
    expect(motifs).toHaveLength(LES_QUATRE.length);
    for (const motif of motifs) {
      expect(motif.startsWith(RESYNC_MARKER)).toBe(true);
      expect(motif).toContain(REFUS_RESYNC);
      expect(motif).toContain('explique par 2100 USDC de flux enregistres');
    }
    expect(h.appels).not.toContain('placeOrder');
    expect(result.placements).toEqual([]);
  });

  /*
   * **La phrase d'E60 demenage** (T6, point 4 du plan) : l'alerte qui la portait
   * ne part pas, donc le rapport du jour la porte, avec l'ecart et l'apport.
   */
  it('le rapport dit l’etat resynchronise, l’apport qui l’explique et le refus d’executer', async () => {
    const h = harnais(APPORT);
    await lance(h);
    const mail = courrier(h);

    const texte = encadre(mail.htmlContent);
    expect(texte).toContain(RESYNC_MARKER);
    expect(texte).toContain('explique par 2100 USDC de flux enregistres');
    expect(texte).toContain(imprime(REFUS_RESYNC));
    expect(mail.subject).toContain('etat resynchronise par un apport, aucun ordre');
  });

  /*
   * Une seule lecture des flux pour la fenetre `]photo, run]` : la
   * reconciliation la fait, le chainage la reprend. La seconde lecture est
   * celle de la carence, sept jours en arriere.
   */
  it('lit la fenetre une fois, depuis la photo, et chaine sur cette lecture', async () => {
    const h = harnais(APPORT);
    const result = complete(await lance(h));

    expect(h.depuis.map((d) => d.toISOString())).toEqual([`${PRICED_ON}T07:00:00.000Z`, '2026-09-05T00:00:00.000Z']);
    // L'apport est neutralise : 102 100 de valeur moins 2 100 de flux, l'indice ne bouge pas.
    expect(result.drawdown.status === 'COMPUTED' && result.drawdown.carried.index.toString()).toBe('1');
  });

  it('un apport a moitie enregistre crie comme avant, refus compris', async () => {
    const h = harnais({ ...APPORT, cashFlows: [convoyeur('1050')] });
    await lance(h);

    expect(evenements(h)).toEqual(['RECONCILIATION_DRIFT']);
    expect(h.pushes[0]?.payload.message).toContain(REFUS_RESYNC);
    expect(encadre(courrier(h).htmlContent)).toBe('');
  });

  it('un apport explique et un BTC disparu : l’alerte part', async () => {
    const h = harnais({ ...APPORT, balances: [solde('BTC', '0.7'), solde('ETH', '12'), solde('USDC', '32100')] });
    await lance(h);

    expect(evenements(h)).toEqual(['RECONCILIATION_DRIFT']);
    expect(encadre(courrier(h).htmlContent)).toBe('');
  });
});

/**
 * Les neuf effets comptes : cinq ecritures — decision, photo, ligne d'ordre, son
 * issue, placement —, trois envois, et l'ouverture du port reel, qui n'a pas
 * lieu en `DRY_RUN` (A24).
 */
const EFFETS = [
  'recordDecision', 'recordSnapshot', 'recordOrder', 'recordPlacement', 'placeOrder',
  'ouvrirExecution', 'notify', 'sendReport', 'ping',
] as const;

const compte = (h: Harnais): Record<string, number> =>
  Object.fromEntries(EFFETS.map((effet) => [effet, h.appels.filter((a) => a === effet).length]));

/**
 * Le run du harnais, compose **comme `daily-main.ts` le compose** en `DRY_RUN` :
 * les vrais ports du harnais passent par `portsInertes`, la meme fonction, et
 * non par une recopie de la substitution.
 */
function enDryRun(h: Harnais): Promise<DailyRunResult> {
  const { db, notifier, mailer, healthcheck, execution } = h.ports;
  const reels: Effets = {
    db: { ...db, close: () => Promise.resolve() },
    notifier,
    mailer,
    healthcheck,
    execution,
  };
  return runDaily({ ...h, ports: { ...h.ports, ...portsInertes(reels, h.log) } });
}

describe('DRY_RUN — des ports inertes a la place des vrais (E14, E15, E16)', () => {
  /*
   * Une journee qui atteint les six effets en mode normal : un ordre, et l'alerte
   * `REBALANCE_EXECUTED` qu'il fait partir. Sans elle, la sonde de comptage
   * serait vraie par vacuite pour ntfy. La photo de la veille concorde avec les
   * soldes : un jour de resynchronisation ne place rien (E60), donc la journee
   * qui place ne peut pas etre aussi celle qui resynchronise.
   */
  const JOURNEE: Scenario = {
    balances: JUSTE_HORS_BANDE,
    snapshot: cache({ BTC: qty('0.94'), ETH: qty('12'), USDC: qty('23000') }, '100000'),
  };

  it('n’appelle aucune des trois ecritures ni aucun des trois envois, que le mode normal atteint', async () => {
    const normal = harnais(JOURNEE);
    await lance(normal);
    expect(compte(normal)).toEqual({
      recordDecision: 4, recordSnapshot: 1, recordOrder: 1, recordPlacement: 1, placeOrder: 1,
      ouvrirExecution: 1, notify: 1, sendReport: 1, ping: 1,
    });

    // La cle de phase 1 : le port reel refuserait de s'ouvrir, et le DRY_RUN ne l'ouvre pas.
    const essai = harnais({ ...JOURNEE, sansTrade: true });
    const result = await enDryRun(essai);

    expect(Object.values(compte(essai)).every((n) => n === 0)).toBe(true);
    expect(essai.lignesOrdres.size).toBe(0);
    expect(essai.appels).not.toContain('cancelOrders');
    expect(essai.table.size).toBe(0);
    expect([...essai.photos.keys()]).toEqual([PRICED_ON]);
    expect(essai.pushes).toEqual([]);
    expect(essai.courriers).toEqual([]);
    expect(essai.pings).toEqual([]);
    // Des reponses RETENU, comptees comme rendues : le code de sortie est celui d'une journee sans panne.
    expect(reported(result)).toBe(true);
    expect(result.report.ping).toEqual({ status: 'RETENU', marked: true });
  });

  /*
   * Le piege du lot : couper les lectures rendrait un run sur une journee vide.
   * La photo de la veille, lue, est ce qui fait conclure a la resynchronisation.
   */
  it('lit la vraie base : photo de la veille, serie, flux et ordres en attente', async () => {
    const essai = harnais({ ...JOURNEE, snapshot: cache({ BTC: qty('0.9'), ETH: qty('12'), USDC: qty('30000') }, '100000') });
    const result = complete(await enDryRun(essai));

    for (const lecture of ['pendingOrders', 'latestSnapshot', 'snapshotSeries', 'recentCashFlows', 'latestCashFlows:8', 'latestExecutedOrders:8']) {
      expect(essai.appels, lecture).toContain(lecture);
    }
    expect(result.previousSnapshot?.runDate).toBe(PRICED_ON);
    expect(result.resync.status).toBe('RESYNCHRONIZED');
    expect(result.outcomes.map((o) => o.recorded)).toEqual(
      LES_QUATRE.map(() => ({ status: 'RETENU', id: DECISION_NON_ECRITE })),
    );
  });

  it('journalise les six champs de chaque jambe qui serait partie, client_order_id du noyau compris', async () => {
    const essai = harnais(JOURNEE);
    const result = await enDryRun(essai);
    const ordres = ordresDe(result, 'rebalance');

    expect(ordres.map((o) => o.clientOrderId)).toEqual([
      clientOrderId({ runDate: RUN_DATE, asset: 'BTC', side: 'SELL', legIndex: 0 }),
    ]);
    expect(essai.lignes.filter((l) => l.startsWith('ordre non place'))).toEqual(
      ordres.map(
        (o) =>
          `ordre non place (port journalisant) : client_order_id=${o.clientOrderId} paire=BTC-USDC cote=SELL quantite=0.14 prix_limite=50000 post_only=true`,
      ),
    );
  });

  it('lit le statut des ordres de la veille, et n’en ecrit aucune transition', async () => {
    const essai = harnais({ ...JOURNEE, enAttente: [ligneDeLaVeille()], statut: 'FILLED' });
    await enDryRun(essai);

    expect(essai.appels).toContain('orderStatus');
    expect(essai.appels).not.toContain('recordTransition');
    expect(essai.lignes).toContain('base inerte : transition FILLED de ubac-veille non ecrite');
  });

  it('critere 4 : lit le carnet pour de vrai, et l’ordre reste RETENU', async () => {
    const essai = harnais(JOURNEE);
    const result = complete(await enDryRun(essai));

    expect(essai.appels).toContain('bestBidAsk');
    expect(result.placements.map((p) => p.kind)).toEqual(['RETENU']);
  });

  /* L'identifiant du portefeuille n'est pas un secret : E8 le journalise a chaque run. */
  it('ne cite aucun secret dans son journal', async () => {
    const essai = harnais(JOURNEE);
    await enDryRun(essai);
    const journal = essai.lignes.join('\n');

    for (const [nom, valeur] of Object.entries(ENV)) {
      if (nom !== 'COINBASE_PORTFOLIO_UUID') expect(journal, nom).not.toContain(valeur);
    }
  });
});

/**
 * **Le journal d'un `DRY_RUN` est sa seule preuve** : le coordinateur rejoue
 * l'image en local et le lit. Chaque port inerte rend une issue `RETENU`, que
 * `daily.ts` journalise pour ce qu'elle est — sans savoir dans quel mode il
 * tourne (E15). Deux journees couvrent les sept ports a issue : l'une annule
 * l'ordre de l'avant-veille puis place, l'autre ecrit la transition d'un ordre
 * rempli.
 */
describe('DRY_RUN — le journal dit « retenu », jamais « parti » (E15, E16)', () => {
  // Concordante avec les soldes : un jour de resynchronisation ne place rien (E60).
  const photoDeLaVeille = cache({ BTC: qty('0.94'), ETH: qty('12'), USDC: qty('23000') }, '100000');
  const ANNULE_PUIS_PLACE: Scenario = {
    balances: JUSTE_HORS_BANDE,
    snapshot: photoDeLaVeille,
    enAttente: [ligneDeLaVeille({ createdAt: new Date('2026-09-10T07:00:00.000Z') })],
    ouverts: [AU_CARNET],
  };
  const REMPLI: Scenario = {
    balances: JUSTE_HORS_BANDE,
    snapshot: photoDeLaVeille,
    enAttente: [ligneDeLaVeille()],
    statut: 'FILLED',
  };
  const ORDRE = clientOrderId({ runDate: RUN_DATE, asset: 'BTC', side: 'SELL', legIndex: 0 });
  const RAPPORT = '🔄 Ubac 2026-09-12 — 100000.00 USDC — jour +0.00 % · cumul +0.00 % — CASH_BAND, 2 jambe(s)';

  /** Ce qu'une ligne ne doit jamais dire d'un effet retenu : un envoi parti, ou le statut d'un vrai succes. */
  const SUCCES = [/\bpartie?\b/i, /pingue/i, /\b(?:SENT|PINGED|RECORDED|PLACED|CANCELLED|ANNULE)\b/];
  const affirmeUnSucces = (ligne: string): boolean => SUCCES.some((motif) => motif.test(ligne));

  /** Les lignes ou `daily.ts` rapporte l'issue d'un port. */
  const issues = (h: Harnais): readonly string[] =>
    h.lignes.filter((l) => /^(?:alerte |rapport quotidien : |healthcheck : |annulation ubac-veille |ordre ubac-veille )|— \w+$| (?:PLACED|RETENU)$/.test(l));

  it('aucune ligne ne dit « parti », « pingue » ni un statut de succes, et chaque port dit RETENU', async () => {
    const annule = harnais(ANNULE_PUIS_PLACE);
    const rempli = harnais(REMPLI);
    const resultats = [await enDryRun(annule), await enDryRun(rempli)];

    expect([...annule.lignes, ...rempli.lignes].filter(affirmeUnSucces)).toEqual([]);
    expect(issues(annule)).toEqual([
      'ordre ubac-veille : PENDING, 0 execute — RETENU',
      'annulation ubac-veille : RETENU',
      'rebalance : CASH_BAND, 2 jambe(s), risque ACCEPTED — RETENU',
      'rebalance_ab (shadow) : CASH_BAND, 2 jambe(s), risque ACCEPTED — RETENU',
      'ladder (shadow) : NONE, 0 jambe(s), risque ACCEPTED — RETENU',
      'dca (shadow) : NONE, 0 jambe(s), risque ACCEPTED — RETENU',
      `rebalance : ${ORDRE} RETENU`,
      'alerte REBALANCE_EXECUTED : retenue, non envoyee (cle-17f612ea44a2)',
      `rapport quotidien : retenu, non envoye — ${RAPPORT}`,
      'healthcheck : retenu, non envoye (CONCLU)',
    ]);
    expect(rempli.lignes).toContain('ordre ubac-veille : FILLED, 0.14 execute — RETENU');
    // RETENU compte comme rendu : le code de sortie et le marqueur sont ceux d'une journee sans panne.
    for (const result of resultats) {
      expect(reported(result)).toBe(true);
      expect(result.report.ping).toEqual({ status: 'RETENU', marked: true });
    }
  });

  /* La moitie normale : ces lignes sont exactement celles d'avant l'issue RETENU. */
  it('en run normal, les lignes d’issue sont inchangees', async () => {
    const annule = harnais(ANNULE_PUIS_PLACE);
    const rempli = harnais(REMPLI);
    const resultats = [await lance(annule), await lance(rempli)];

    expect(issues(annule)).toEqual([
      'ordre ubac-veille : PENDING, 0 execute — RECORDED',
      'annulation ubac-veille : ANNULE',
      'rebalance : CASH_BAND, 2 jambe(s), risque ACCEPTED — RECORDED',
      'rebalance_ab (shadow) : CASH_BAND, 2 jambe(s), risque ACCEPTED — RECORDED',
      'ladder (shadow) : NONE, 0 jambe(s), risque ACCEPTED — RECORDED',
      'dca (shadow) : NONE, 0 jambe(s), risque ACCEPTED — RECORDED',
      `rebalance : ${ORDRE} PLACED`,
      'alerte REBALANCE_EXECUTED : partie (cle-17f612ea44a2)',
      `rapport quotidien : parti (HTTP 201) — ${RAPPORT}`,
      'healthcheck : pingue (CONCLU)',
    ]);
    expect(rempli.lignes).toContain('ordre ubac-veille : FILLED, 0.14 execute — RECORDED');
    for (const result of resultats) {
      expect(reported(result)).toBe(true);
      expect(result.report.ping).toEqual({ status: 'PINGED', marked: true });
    }
  });
});
