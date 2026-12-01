import type { Decimal } from 'decimal.js';

import type { Alert, AlertEvent, AlertPriority } from '../adapters/notifier.js';
import { DRAWDOWN_ALERT_THRESHOLD } from '../core/drawdown-alert.js';
import type { IsoDate, Rejection, StrategyName, UsdcAmount, Verdict } from '../core/types.js';
import type { Resynchronization } from './reconcile.js';
import type { DrawdownAlert } from './snapshot.js';

/**
 * Ce qui merite un push, et comment ca se lit sur un telephone. **Module pur** :
 * aucune IO, aucune horloge, aucun envoi. Il prend l'etat d'un run et rend une
 * liste d'alertes ; c'est `daily.ts` qui les fait partir.
 *
 * Cette separation n'est pas decorative. Elle permet d'eprouver « quel
 * evenement declenche quoi » sans reseau, sans jeton et sans double de
 * transport — et c'est la moitie du lot qui a le plus de chances de se tromper.
 *
 * ## Les sept evenements : un ajout a la spec, et un nom elargi
 *
 * Leurs **noms** sont figes depuis Q6a1, dans `ALERT_EVENTS` : ce module y
 * ajoute la priorite, l'ordre d'emission et le declencheur de chacun.
 *
 * Le §9 en nomme six : reequilibrage execute, drawdown, `REBALANCE_TOO_LARGE`,
 * divergence de reconciliation, jambe rejetee, job en echec. Deux ecarts sont
 * assumes, et `docs/alertes.md` §2 bis porte le detail :
 *
 * - **`RUN_ABORTED` est ajoute.** Le §9 ne prevoit d'alerte d'abandon que pour
 *   la divergence de reconciliation. Or un run abandonne n'ecrit **rien** — ni
 *   decision, ni photo — donc depuis la base il est indistinguable d'un job qui
 *   n'a pas tourne. Le cas s'est produit en reel : portefeuille vide, valeur
 *   totale nulle, abandon propre a l'etape de **valorisation**, aucune trace. Un
 *   evenement qui ne couvrirait que la divergence aurait laisse ce run-la muet.
 *   `RUN_ABORTED` couvre donc **tout** abandon ; il n'y en a plus d'autre sorte.
 * - **`RECONCILIATION_DRIFT` n'est plus un abandon.** Depuis Q10, une divergence
 *   au-dela du seuil rafraichit le cache et laisse le run continuer. L'evenement
 *   du §9 garde son nom et sa priorite, et change de declencheur : il annonce que
 *   l'etat interne s'est **resynchronise** sur l'exchange. C'est la moitie qui
 *   compte du lot — une resynchronisation silencieuse serait pire que l'impasse
 *   qu'elle remplace, personne ne saurait que le portefeuille a bouge hors du
 *   systeme. Consequence : cet evenement peut desormais **accompagner** un
 *   `RUN_ABORTED` du meme jour, la ou les deux s'excluaient.
 * - **`RISK_REJECTED` est plus large que « jambe rejetee ».** La couche risque
 *   rejette aussi au niveau du run, sans indice de jambe — `MIN_CASH` et
 *   `MAX_EXPOSURE` en particulier, qui disent que le portefeuille est hors de
 *   ses propres limites. S'en tenir litteralement a la jambe aurait rendu ces
 *   deux-la silencieux. L'evenement couvre donc **tout code de rejet** autre que
 *   `REBALANCE_TOO_LARGE`, lequel garde le sien parce que le §9 le nomme a part.
 *   Depuis S7b, il couvre aussi la jambe **refusee par l'exchange** pour un
 *   autre motif que le post-only ; le refus post-only, normal, n'alerte pas.
 *
 * ## Ce qui n'alerte pas
 *
 * `verdict.ignored` ne declenche rien. Une jambe residuelle de 12 USDC ecartee
 * en `LEG_TOO_SMALL` n'est pas un rejet : c'est le fonctionnement normal, et
 * `core/types.ts` separe les deux listes precisement pour qu'on ne les confonde
 * pas. Les confondre donnerait un push quasi quotidien, donc un operateur qui
 * apprend a ignorer ses alertes.
 *
 * Le drawdown n'alerte pas tous les jours sous le seuil, mais **au franchissement
 * de -25 % et a chaque palier plus profond de 10 points** (epic #122). Un jour
 * deja signale (`SIGNALED`), au-dessus du seuil ou sans recul calculable (`INACTIVE`)
 * ne pousse rien ; un second run du meme jour (`sameDayReread`) ne renvoie pas
 * le push du premier. Le titre nomme le palier, et le corps le palier precedent.
 *
 * Un run qui conclut sans rien de tout cela ne produit **aucune** alerte. Le
 * silence est le cas nominal ; c'est le healthcheck externe, au lot suivant, qui
 * distingue un silence normal d'un job qui n'a pas tourne.
 */

/**
 * Les etapes ou `daily.ts` peut abandonner. Le type suit son `DailyAbort`, d'ou
 * `RECONCILE` a disparu : la reconciliation n'abandonne plus.
 */
export type AbortStep = 'VALUATION' | 'DECIDE';

export type RunEnding =
  | { readonly status: 'COMPLETED' }
  | {
      readonly status: 'ABORTED';
      readonly step: AbortStep;
      readonly code: string;
      readonly reason: string;
    }
  /** Une exception a echappe au run : le job est en echec, pas abandonne. */
  | { readonly status: 'FAILED'; readonly reason: string };

/** Le verdict de la couche risque pour une strategie, tel que le run l'a obtenu. */
export interface RiskOutcome {
  readonly strategy: StrategyName;
  readonly isShadow: boolean;
  readonly verdict: Verdict;
}

/**
 * L'etape 6 d'une strategie, telle que l'alerte la raconte (E27). `placed` :
 * les ordres acceptes par l'exchange ; `executed` et `partial` : ceux que le
 * statut lu juste apres dit entierement ou partiellement executes. **Les deux
 * comptes different le plus souvent** — un limit post-only au repos n'est pas
 * encore execute quand le run le relit —, et c'est pourquoi l'alerte porte les
 * deux au lieu d'un seul.
 *
 * Une entree a `placed` nul n'emet pas `REBALANCE_EXECUTED` : rien n'est parti.
 * Elle peut porter des refus qui, eux, alertent.
 */
export interface RebalanceExecuted {
  readonly strategy: StrategyName;
  readonly placed: number;
  readonly executed: number;
  readonly partial: number;
  /** Montant engage au prix limite, sur les ordres places. */
  readonly notional: UsdcAmount;
  /** `total_fees` lus, sur les ordres dont le statut a ete lu. */
  readonly fees: UsdcAmount;
  /** Jambes refusees en post-only : le fonctionnement normal du §7, comptees sans alerter. */
  readonly postOnlyRejected: number;
  /** Jambes refusees pour **un autre motif** : chacune alerte, en `RISK_REJECTED`. */
  readonly refused: readonly { readonly clientOrderId: string; readonly reason: string }[];
}

export interface AlertInput {
  readonly runDate: IsoDate;
  readonly ending: RunEnding;
  readonly drawdownAlert: DrawdownAlert;
  /** §7 : l'etat interne s'est-il resynchronise sur l'exchange ce jour-la. */
  readonly resync: Resynchronization;
  readonly outcomes: readonly RiskOutcome[];
  readonly executed: readonly RebalanceExecuted[];
}

/**
 * Le catalogue : une entree par evenement, et **une seule table pour les deux
 * choses** qu'un evenement porte en propre — sa priorite et son rang dans le
 * flot. Deux tables auraient pu diverger ; celle-ci est indexee par
 * `AlertEvent`, donc un evenement ajoute sans entree ne compile pas.
 *
 * `URGENT` traverse le mode « ne pas deranger » ; il est reserve a ce qui ne
 * peut pas attendre le lendemain matin — le capital bouge mal, ou le systeme ne
 * fait pas son travail. `HIGH` va a ce qui marche comme prevu et se raconte :
 * un reequilibrage passe, un garde-fou qui a mordu. Tout mettre en `URGENT`
 * reviendrait a n'avoir qu'un niveau, et l'operateur apprendrait a les ignorer
 * tous.
 *
 * Rien n'est importe d'`adapters/` en valeur : `src/jobs/` ne connait des
 * adapters que leurs types, et `test/jobs/purete.test.ts` (A20) le tient. C'est
 * pourquoi l'ordre est relu de cette table plutot que du tableau
 * `ALERT_EVENTS` de `notifier.ts`, et c'est une sonde — pas un import — qui
 * verifie que les deux listes disent la meme chose.
 */
const CATALOGUE: Readonly<Record<AlertEvent, AlertPriority>> = {
  REBALANCE_EXECUTED: 'HIGH',
  DRAWDOWN: 'URGENT',
  REBALANCE_TOO_LARGE: 'URGENT',
  RECONCILIATION_DRIFT: 'URGENT',
  RISK_REJECTED: 'HIGH',
  RUN_ABORTED: 'URGENT',
  JOB_FAILED: 'URGENT',
};

/**
 * L'ordre d'emission, lu de l'ordre de declaration du catalogue. Le recopier a
 * la main aurait donne un second endroit a tenir d'accord ; `Object.keys` sur
 * des cles non numeriques rend l'ordre d'insertion, et c'est celui du catalogue.
 */
export const ALERT_ORDER: readonly AlertEvent[] = Object.keys(CATALOGUE) as AlertEvent[];

/**
 * Le fabricant, et **le seul**. `runDate` est un champ de l'`Alert` depuis
 * Q6a1 : il entre dans la cle deterministe, donc deux runs du meme evenement a
 * deux jours differents ne portent pas la meme cle. Il reste aussi dans le
 * titre, ou c'est l'operateur qui le lit ; la cle, elle, ne se lit pas sur un
 * ecran verrouille.
 */
function alert(runDate: IsoDate, event: AlertEvent, title: string, body: string): Alert {
  return { event, priority: CATALOGUE[event], runDate, title, body };
}

/** Une strategie nommee comme la lit l'operateur : la production, ou une ombre. */
function nommer(strategy: StrategyName, isShadow: boolean): string {
  return isShadow ? `${strategy} (ombre)` : strategy;
}

/** Un rejet, une ligne : le code, la jambe s'il y en a une, puis le motif. */
function ligne(rejection: Rejection): string {
  const jambe = rejection.legIndex === undefined ? '' : ` (jambe ${String(rejection.legIndex)})`;
  return `${rejection.code}${jambe} : ${rejection.reason}`;
}

/**
 * Les codes d'un verdict rejete se **partagent** entre deux evenements :
 * `REBALANCE_TOO_LARGE` d'un cote, tout le reste de l'autre. Un partage, donc :
 * aucun code n'apparait deux fois, aucun ne disparait, et un verdict qui porte
 * les deux sortes produit exactement deux alertes.
 */
function rejets(runDate: IsoDate, outcome: RiskOutcome): Alert[] {
  if (outcome.verdict.status !== 'REJECTED') return [];
  const qui = nommer(outcome.strategy, outcome.isShadow);
  const trop = outcome.verdict.rejections.filter((r) => r.code === 'REBALANCE_TOO_LARGE');
  const autres = outcome.verdict.rejections.filter((r) => r.code !== 'REBALANCE_TOO_LARGE');
  const alerts: Alert[] = [];
  if (trop.length > 0) {
    alerts.push(
      alert(
        runDate,
        'REBALANCE_TOO_LARGE',
        `Ubac ${runDate} — reequilibrage trop gros, ${qui}`,
        `Le reequilibrage propose depasse la part maximale que la couche risque autorise en une fois.\n${trop.map(ligne).join('\n')}`,
      ),
    );
  }
  if (autres.length > 0) {
    alerts.push(
      alert(
        runDate,
        'RISK_REJECTED',
        `Ubac ${runDate} — decision rejetee, ${qui}`,
        `La couche risque a refuse la decision du jour.\n${autres.map(ligne).join('\n')}`,
      ),
    );
  }
  return alerts;
}

/**
 * Tout abandon, quelle qu'en soit l'etape. Il n'y a plus de partage : la
 * divergence de reconciliation n'abandonne plus, donc `RUN_ABORTED` couvre seul
 * les deux etapes qui restent — y compris le portefeuille non valorisable, qui
 * est le cas reellement observe.
 */
function abandon(runDate: IsoDate, ending: Extract<RunEnding, { status: 'ABORTED' }>): Alert {
  return alert(
    runDate,
    'RUN_ABORTED',
    `Ubac ${runDate} — run abandonne (${ending.step})`,
    `Le run s'est arrete avant de conclure, donc sans rien ecrire : ni decision, ni photo. Depuis la base, la journee est vide comme si le job n'avait pas tourne — c'est cette alerte qui fait la difference.\n${ending.code} : ${ending.reason}`,
  );
}

/**
 * **Une divergence entierement expliquee par les flux enregistres ne crie pas**
 * (CV15, Q4 = 1) : le lendemain d'un apport, le portefeuille a bouge du montant
 * que l'operateur — ou le convoyeur — a lui-meme enregistre, et une alerte
 * `URGENT` pour ce fait apprendrait a les ignorer toutes.
 *
 * Deux conditions, et les deux comptent :
 *
 * - **toutes** les divergences sont expliquees (`reconcile.ts` le tranche) — un
 *   apport ne tait pas un BTC disparu le meme jour ;
 * - **le run a conclu**, donc le rapport part et dit a la place de l'alerte la
 *   resynchronisation, l'apport qui l'explique et le refus d'executer (E60). Un
 *   abandon n'a pas de rapport : l'alerte part alors comme avant, pour que le
 *   fait ait toujours un canal.
 *
 * Rien d'autre ne change : la resynchronisation, son marqueur et le refus
 * tombent les memes jours, seul le canal qui le dit change.
 */
function ditParLeRapport(input: AlertInput): boolean {
  return input.resync.status === 'RESYNCHRONIZED' && input.resync.explainedByFlows && input.ending.status === 'COMPLETED';
}

/** Un palier en pourcentage entier, calcule en Decimal : `-0.35` s'ecrit `-35 %`. */
function palier(tier: Decimal): string {
  return `${tier.times(100).toFixed(0)} %`;
}

/**
 * Le push d'un jour d'alerte de drawdown. Au franchissement du seuil (palier -25)
 * le titre est celui d'avant les paliers ; a un palier plus profond il le nomme.
 * Le corps reprend le motif de `snapshot.ts`, suivi du palier precedemment signale
 * quand il y en a un : un saut de plusieurs paliers depuis un etat vierge n'en a
 * pas, et n'ecrit donc pas la ligne.
 */
function drawdown(runDate: IsoDate, active: Extract<DrawdownAlert, { status: 'ACTIVE' }>): Alert {
  const titre = active.tier.eq(DRAWDOWN_ALERT_THRESHOLD) ? 'drawdown au seuil' : `drawdown au palier ${palier(active.tier)}`;
  const precedent = active.previousTier === undefined ? '' : `\nPalier precedent signale : ${palier(active.previousTier)}.`;
  return alert(runDate, 'DRAWDOWN', `Ubac ${runDate} — ${titre}, reequilibrages maintenus`, `${active.reason}${precedent}`);
}

/**
 * Toutes les alertes d'un run, dans l'ordre du catalogue. L'ordre sort du tri
 * et non d'une liste recopiee a la main : ajouter une entree au catalogue la
 * place, sans qu'un second endroit ait a etre tenu d'accord. Le tri de
 * `Array.prototype.sort` etant stable, deux alertes du meme evenement gardent
 * l'ordre des strategies.
 *
 * **C'est le seul endroit du depot qui fabrique une alerte.** Le run n'en
 * construit aucune de son cote.
 */
export function alertsFor(input: AlertInput): readonly Alert[] {
  const alerts: Alert[] = [];

  for (const done of input.executed) {
    if (done.placed === 0) continue;
    const rejets =
      done.postOnlyRejected === 0 ? '' : ` ${String(done.postOnlyRejected)} jambe(s) refusee(s) en post-only, non replacee(s).`;
    alerts.push(
      alert(
        input.runDate,
        'REBALANCE_EXECUTED',
        `Ubac ${input.runDate} — ordres places, ${done.strategy}`,
        `${String(done.placed)} ordre(s) place(s), ${String(done.executed)} execute(s), ${String(done.partial)} partiel(s) a la lecture qui a suivi. ` +
          `${done.notional.toFixed(2)} USDC engages au prix limite, frais reels ${done.fees.toFixed(2)} USDC.${rejets}`,
      ),
    );
  }

  if (input.drawdownAlert.status === 'ACTIVE' && !input.drawdownAlert.sameDayReread) {
    /*
     * Le texte vient de `snapshot.ts` et n'est pas reecrit ici : c'est celui du
     * journal du run et de l'encadre du rapport (la ligne de `decisions` ne le
     * porte plus). Une seule source, donc l'alerte, le journal et le rapport ne
     * peuvent pas raconter deux chiffres differents — et le seuil
     * reste celui du §6, borne incluse, sans qu'un second seuil existe.
     *
     * Le push ne part qu'un jour d'alerte (franchissement ou nouveau palier) :
     * `SIGNALED` et `INACTIVE` ne produisent rien, et un second run du meme jour
     * (`sameDayReread`) rejoue la decision du premier sans renvoyer son push.
     * Cela ne retire que `DRAWDOWN` ; les autres alertes du run partent comme
     * avant. Un abandon a `DECIDE` garde son alerte mais n'ecrit pas de photo :
     * le run suivant relit la meme veille, donc re-signale — un push double
     * vaut mieux qu'une alerte perdue (D4).
     */
    alerts.push(drawdown(input.runDate, input.drawdownAlert));
  }

  if (input.resync.status === 'RESYNCHRONIZED' && !ditParLeRapport(input)) {
    /*
     * Le texte vient de `reconcile.ts`, comme celui du drawdown vient de
     * `snapshot.ts` : c'est aussi celui que porte la ligne de `decisions` du
     * jour, donc l'ecran verrouille et la base ne peuvent pas annoncer deux
     * ecarts differents. Le titre, lui, dit ce qui a change — l'etat interne,
     * pas l'exchange — parce que c'est ce qu'on lit d'abord et que « divergence
     * de reconciliation » laissait croire a un run arrete.
     */
    alerts.push(
      alert(
        input.runDate,
        'RECONCILIATION_DRIFT',
        `Ubac ${input.runDate} — etat interne resynchronise sur l'exchange`,
        input.resync.reason,
      ),
    );
  }

  for (const outcome of input.outcomes) alerts.push(...rejets(input.runDate, outcome));

  /*
   * Un refus de l'exchange **autre que post-only** part en `RISK_REJECTED`, le
   * « jambe rejetee » du §9. Le post-only, lui, se tait : c'est le §7 qui marche,
   * et l'alerter chaque fois apprendrait a l'operateur a ignorer l'evenement.
   */
  for (const done of input.executed) {
    if (done.refused.length === 0) continue;
    alerts.push(
      alert(
        input.runDate,
        'RISK_REJECTED',
        `Ubac ${input.runDate} — jambe refusee par l'exchange, ${done.strategy}`,
        `L'exchange a refuse ${String(done.refused.length)} jambe(s) pour un autre motif que le post-only : ce n'est pas le fonctionnement normal, et rien n'est replace dans ce run.\n` +
          done.refused.map((r) => `${r.clientOrderId} : ${r.reason}`).join('\n'),
      ),
    );
  }

  if (input.ending.status === 'ABORTED') alerts.push(abandon(input.runDate, input.ending));

  if (input.ending.status === 'FAILED') {
    alerts.push(
      alert(
        input.runDate,
        'JOB_FAILED',
        `Ubac ${input.runDate} — job en echec`,
        `Une exception a echappe au run. Ce qui etait ecrit avant l'exception l'est reste ; le reste n'a pas eu lieu.\n${input.ending.reason}`,
      ),
    );
  }

  const rang = (event: AlertEvent): number => ALERT_ORDER.indexOf(event);
  return [...alerts].sort((a, b) => rang(a.event) - rang(b.event));
}
