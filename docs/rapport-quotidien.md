# Rapport quotidien

Le rapport email de la spec §9, en trois fichiers et trois responsabilités :

| Fichier | Ce qu'il fait |
|---|---|
| `src/report/daily-report.ts` | **rend** le courrier — sujet, HTML, tags |
| `src/adapters/mailer.ts` | **l'envoie**, par l'API HTTP Brevo `/v3/smtp/email` |
| `src/jobs/daily.ts` | **décide qu'il part**, une fois le run conclu et les alertes poussées |

Rendre et envoyer sont séparés pour une raison précise : le rendu est pur, donc
il se compare à une sortie attendue sans réseau, sans clé et sans run.
`test/report/daily-report.test.ts` rend le rapport entier sur un état figé et le
compare ligne à ligne ; `test/adapters/mailer.test.ts` relit le corps
réellement publié contre un transport double ; `test/jobs/daily.test.ts` tient
le branchement.

Le run quotidien est décrit dans [run-quotidien.md](run-quotidien.md) ; les
métriques que le rapport consomme viennent de `src/jobs/snapshot.ts`. Le canal
court — les alertes push — est dans [alertes.md](alertes.md).

## 1. Condition de réception : SPF et DKIM

**Le domaine d'envoi doit être authentifié SPF et DKIM, sinon les rapports
finissent en spam** (§9). Ce n'est pas une affaire de code : ce sont deux
enregistrements DNS à poser, et c'est l'opérateur qui s'en charge dans la
console Brevo. C'est fait, et vérifié en réel — Brevo a rendu 201 et l'événement
`delivered` est confirmé.

**Le domaine n'est pas dans le dépôt, et le nom que la spec avance n'est pas
celui en service.** Le §9 écrit `olalpinesolutions` ; l'adresse réellement
utilisée arrive par `BREVO_SENDER`. Aligner la spec est une décision de
l'opérateur, pas un ajustement technique : l'écart est signalé ici, il n'est pas
tranché ici. Figer le domaine en constante du dépôt aurait de toute façon été le
mauvais choix — il appartient à l'opérateur, pas au code.

Aucun test de ce dépôt n'en dépend, et c'est délibéré : le rendu ne parle à
personne, et l'envoi est testé contre un double de transport. Un rapport qui
part sans SPF ni DKIM part quand même — il arrive simplement en indésirable, ce
qu'aucune assertion locale ne peut constater. Ce que les tests **peuvent** dire
s'arrête au 201 ; la réception est affaire de DNS.

## 2. Ce que le rapport contient

Les six points du §9, dans l'ordre où ils apparaissent. L'alerte de drawdown
(un jour d'alerte seulement, voir « L'alerte de drawdown, au palier et en
mention » plus bas), l'encadré de resynchronisation et l'encadré du recalcul au
mid, quand ils existent, passent avant l'en-tête :

| Section | Contenu | Source |
|---|---|---|
| En-tête | valeur totale, P&L jour et cumulé en TWR | `totalValue`, `portfolio_twr_index` |
| Distance au prochain déclenchement | poids USDC contre sa bande, ratio BTC/ETH contre la sienne quand B est armé | calculée par le rendu |
| **Évolution du portefeuille (TWR cumulé)** | le **graphe du TWR cumulé** (section 10), ou la phrase qui dit pourquoi il n'y en a pas encore | `snapshots.benchmarks`, `series` |
| Décision du jour | les quatre stratégies, `trigger NONE` compris, avec le verdict de risque | `outcomes` |
| **Ordres du jour** (E28, S7b) | les comptes **placé**, **exécuté**, **partiel**, **non exécuté**, statut non lu, rejeté post-only et rejeté pour un autre motif, puis les **frais réels** ; le détail jambe par jambe quand un ordre est parti. Le tableau des comptes est là tous les jours, zéros compris : une section qui disparaîtrait les jours sans ordre ne dirait pas si rien n'est parti | `executions`, lues par `src/jobs/suivi.ts` |
| Allocation | poids constatés contre cibles, et l'écart | `weights`, `params.targets` |
| Comparaison | TWR, max drawdown et Sharpe 90 j, portefeuille contre hold BTC et hold 50/50 ; ladder et DCA y figurent **sans courbe**, avec leur raison (section 6) | `snapshots.benchmarks` |
| Métriques indisponibles | ce que le noyau n'a pas pu rendre, et pourquoi | `benchmarkGaps` |
| **Derniers mouvements** | les huit derniers mouvements, apports, retraits et ordres exécutés, en un seul tableau du plus récent au plus ancien : date, mouvement, montant signé vu du cash et détail ; tous les jours, liste vide ou lecture en échec compris (section 11) | `movements`, lus par `latestCashFlows()` et `latestExecutedOrders()` |
| **Lexique** | une définition d'une phrase par terme de jargon que le corps imprime (section 9) | `src/report/lexique.ts` |

**L'alerte de drawdown, au palier et en mention** (§6.2 de la spec, epic #122).
Le rapport ne répète plus l'alerte chaque jour passé sous −25 %. Trois cas, selon
ce que la photo a signalé :

- **Un jour d'alerte** (franchissement de −25 %, ou nouveau palier de 10 points) :
  l'encadré « ALERTE — » passe avant l'en-tête. Au franchissement, c'est le texte
  du run, celui que porte aussi le push. À un palier plus profond, il dit le recul
  réel et le palier : `ALERTE — recul -36.40 % depuis le plus haut, nouveau palier -35 %.`
- **Un jour déjà signalé** (sous −25 %, sans nouveau palier) : pas d'encadré, pas de
  🚨. Le corps porte une **mention discrète**, une ligne de texte simple, sans
  encadré ni couleur propre : `Recul -26.17 % depuis le plus haut, sous le seuil
  d'alerte de -25 % : deja signale, prochain palier a -35 %.` Au dernier palier
  (−95 %), le palier suivant serait sous −100 % : la mention ne l'annonce pas.
- **Au-dessus de −25 %, ou recul indisponible** : rien, ni encadré ni mention.

La mention ne remplace pas la décision de production, qui est la même un jour
d'alerte et un jour silencieux (D6). Le lexique ne gagne rien pour elle : son
entrée « alerte de drawdown » ne suit que l'encadré, donc que les jours d'alerte.

**L'encadré du recalcul au mid** (D7, `docs/specs/ubac-prix-au-carnet.md`) est un
encadré d'information, sur le modèle de celui de la resynchronisation. Il n'existe
que le jour où la décision de production a été refaite sur le mid en direct
(`liveRecompute.status === 'RECOMPUTED'`) : « Decision de production recalculee
sur le mid en direct », le poids USDC de la production au mid
(`intent.weightsBefore.USDC`), la précision que les ombres, l'allocation et les
distances au déclencheur restent à la clôture, puis le texte du run, qui porte
les écarts signés des deux actifs et ce que la clôture proposait. Un recalcul
refusé n'ouvre pas d'encadré : le rejet `PRICE_SANITY` et son motif, dans la
section « Décision du jour », le disent déjà. L'objet du courrier et les alertes
ne changent pas.

HTML en ligne, une colonne, largeur maximale de 520 px : ni feuille de style, ni
image, ni police distante. Un client mobile qui bloque les ressources externes —
c'est le défaut de la plupart — rend le même rapport. Le corps est **sans
accent**, comme les `reason` du noyau qu'il cite telles quelles. L'objet l'est
aussi, avec une exception : l'emoji de gravité en tête (voir plus bas), qui
s'ajoute à `—` et `·`, seuls caractères non ASCII admis, et seulement dans l'objet.

Tag `daily-report` sur chaque envoi (§9), figé dans `REPORT_TAG` et **imposé**
par l'envoi : `mailer.ts` importe la constante — deux littéraux divergeraient —
et l'ajoute en tête de ce qu'il reçoit plutôt que de le retransmettre. Le §9 dit
« sur chaque envoi », et le seul endroit qui sache ce qu'est un envoi est
celui-là ; un rendu qui oublierait le tag part quand même tagué.

### Un rapport part même quand rien ne se passe

`renderDailyReport` rend un courrier pour tout run achevé. Aucune branche ne rend
`undefined`, et l'objet du message dit ce qui s'est passé :

```
✅ Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — aucun declenchement
🔄 Ubac 2026-09-13 — 100000.00 USDC — jour -8.33 % · cumul +10.00 % — CASH_BAND, 2 jambe(s)
🚨 Ubac 2026-09-13 — 100000.00 USDC — jour n/d · cumul +25.00 % — ALERTE DRAWDOWN (recul -26.12 %) — CASH_BAND, 2 jambe(s)
🔄 Ubac 2026-09-14 — 98000.00 USDC — jour -2.00 % · cumul +22.50 % — CASH_BAND, 2 jambe(s)
✅ Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — etat resynchronise par un apport, aucun ordre
⚠️ Ubac 2026-09-13 — 100000.00 USDC — jour +4.17 % · cumul +25.00 % — REJETE MIN_CASH
```

Le segment « jour X · cumul Y » reprend la case d'en-tete du corps — P&L jour et
P&L cumulé en TWR, §4 — pour que l'objet se lise sur un écran verrouillé. Ce sont
les **mêmes** métriques, mises en forme par le même `signedPct` : signe explicite,
deux décimales, point décimal. L'objet ne peut donc pas dire autre chose que le
corps. Là où la case dit « indisponible » (pas de photo de la veille, indice du
jour absent ou non fini), l'objet dit « n/d » : jamais une variation de valeur
brute (C27). Le segment figure aussi les jours d'alerte de drawdown et de
resynchronisation ; la mention d'alerte de drawdown, qui ne remplace pas la décision de
production, la précède, et la décision reste en fin. Ce segment n'existe que les
jours d'alerte. La ligne du 2026-09-14, dans l'exemple, est le lendemain de celle
du 2026-09-13 : toujours sous −25 %, mais déjà signalé. Son objet n'a ni 🚨 ni
« ALERTE DRAWDOWN », et son emoji suit la table ci-dessous (ici 🔄, la décision a
placé des ordres) ; c'est le corps qui porte la mention discrète.

La dernière forme est celle d'un jour où l'état interne s'est resynchronisé et
où **toutes** les divergences sont expliquées par les flux enregistrés (CV15,
`docs/reconciliation.md` §2 ter) : `RECONCILIATION_DRIFT` ne part pas ce
jour-là, et c'est un encadré en tête du rapport qui porte son texte — l'écart,
l'apport qui l'explique, et le refus d'exécuter du jour (E60). Un écart non
expliqué part en alerte, et le corps ne le répète pas.

#### L'emoji de gravité de l'objet

L'objet commence par **un seul emoji**, celui de la situation la plus grave du
jour : 🚨 > ⚠️ > 🔄 > ✅. Il se lit sur un écran verrouillé, sans ouvrir le
courrier. Seule la **production** compte : les ombres n'ont aucun effet. Les
lignes se lisent dans l'ordre, la première qui s'applique donne l'emoji, et la
première qui porte un mot donne la cause. La ligne 1 ne vaut que les jours
d'alerte : un jour déjà signalé, sous −25 %, ou sans recul disponible, la table se
lit **à partir de la ligne 2**, comme si l'alerte n'existait pas.

| # | Situation | Emoji | Mot dans l'objet |
|---|---|---|---|
| 1 | **jour d'alerte** de drawdown (franchissement ou nouveau palier) | 🚨 | `ALERTE DRAWDOWN (recul …)`, déjà présent |
| 2 | verdict de la production `REJECTED`, code `REBALANCE_TOO_LARGE` | 🚨 | `REJETE <codes>` |
| 3 | resynchronisation dont l'écart n'est pas expliqué par les flux | 🚨 | `ETAT RESYNCHRONISE, ECART NON EXPLIQUE` |
| 4 | verdict de la production `REJECTED`, autre code (dont `liveRecompute.REFUSED`, par son rejet `PRICE_SANITY`) | ⚠️ | `REJETE <codes>` |
| 5 | au moins un rejet d'exécution qui n'est pas post-only | ⚠️ | `ORDRE REFUSE` |
| 6 | au moins un ordre au statut `NON_LU` | ⚠️ | `STATUT D'ORDRE NON LU` |
| 7 | `reason` de la production commençant par `ORDRES_EN_VOL` | ⚠️ | `ORDRES EN VOL, RIEN PLACE` |
| 8 | aucune stratégie de production | ⚠️ | `aucune strategie de production` |
| 9 | trigger autre que `NONE`, verdict `ACCEPTED`, aucune des lignes 1 à 8 | 🔄 | la décision existante |
| 10 | trigger `NONE` | ✅ | `aucun declenchement` |
| 11 | resynchronisation expliquée par les flux | ✅ | le texte existant |

Les codes sont dédoublonnés, triés par ordre alphabétique et joints par `,`,
contrairement à la pastille `REJECTED:` du corps, qui les liste dans l'ordre
du verdict, sans dédoublonner ni trier. ⚠️ s'écrit avec son sélecteur de
variante (U+FE0F).

Trois choix, relus et tranchés :

- **H1** — le mot de cause **remplace** le segment de décision, il ne s'y ajoute
  pas : un jour d'`ORDRE REFUSE`, l'objet ne dit plus « CASH_BAND, 2 jambe(s) »,
  qui trompe. L'alerte de drawdown, un jour d'alerte, précède toujours la décision ou la cause.
- **H2** — plusieurs causes le même jour : un seul mot, celui de la ligne la plus
  haute de la table. Un rejet (ligne 4) et un statut `NON_LU` (ligne 6) donnent
  `REJETE …`. Le corps détaille le reste.
- **H3** — la priorité s'applique strictement aux lignes 9 et 11 : une
  resynchronisation expliquée avec un trigger autre que `NONE` et un verdict
  `ACCEPTED` donne 🔄, et le segment reste « etat resynchronise par un apport,
  aucun ordre ».

Ne changent pas l'emoji : les refus post-only (tous refusés, c'est 🔄), l'ambre
« Non execute », les cases de distance ou d'allocation, les métriques
indisponibles, un verdict `REJECTED` d'une ombre et ses exécutions anormales.
`JOB_FAILED` et `RUN_ABORTED` sont hors périmètre : aucun courrier ne part.

Un run sans action doit laisser une trace : sans elle, l'opérateur ne distingue
pas un système qui n'a rien eu à faire d'un système qui n'a pas tourné. La
surveillance de l'absence, elle, ne passe pas par le mail — c'est le healthcheck
du §9, et il appartient au lot Q6.

**Ce n'est pas seulement une propriété du rendu, c'est une propriété de l'envoi.**
`deliverReport` n'a aucune condition sur le trigger : tout run conclu poste son
courrier. La sonde du branchement le vérifie sur un run dont les quatre
stratégies rendent `NONE`.

## 2 bis. Un run abandonné n'envoie pas de rapport

Tranché, et pas laissé au hasard : `deliverReport` prend une **branche nommée**
qui journalise son motif et rend `SKIPPED`.

| Fin du run | Rapport | Ce qui prévient l'opérateur |
|---|---|---|
| `COMPLETED` | envoyé, `trigger NONE` compris | le rapport lui-même |
| `ABORTED` (valorisation, stratégie indécidable) | `SKIPPED` | alerte `RUN_ABORTED`, priorité `URGENT` |
| exception | aucun | alerte `JOB_FAILED`, puis l'erreur remonte |

Deux raisons, et la première suffirait.

1. **L'abandon est déjà dit, et mieux dit.** Un push part dans la minute, avec
   l'étape, le code et le motif. Un courrier qui répéterait la même nouvelle au
   petit déjeuner arriverait après la bataille. Le silence que le §9 craignait —
   un abandon indistinguable d'un job qui n'a pas tourné — est fermé par
   l'alerte : [alertes.md](alertes.md) §2 bis, et `RUN_ABORTED` existe pour ça.
2. **Un rapport d'abandon serait un rapport à trous.** Distance au
   déclenchement, allocation, comparaison, P&L : rien de tout cela n'existe
   quand le run s'arrête à la réconciliation. `CompletedRun` les exige tous, et
   `test/report/contrat-run.test-d.ts` refuse un run abandonné **par le typage**.
   Un courrier dont cinq sections sur six diraient « indisponible » apprendrait
   à ne plus ouvrir le courrier.

Ce qui lèverait la décision : un rendu d'abandon qui **ne serait pas** le rapport
quotidien amputé — une page qui dit l'étape, l'état lu et ce qu'il aurait fallu
pour continuer. C'est un autre objet, et un autre lot.

## 2 ter. Un échec d'envoi ne fait pas échouer le run

Le rapport part **après** que tout est écrit — décisions, photo, alertes. Un
refus de Brevo, une panne réseau ou un délai dépassé ne défont donc rien : le
statut reste `COMPLETED`, les quatre lignes de `decisions` et la photo du jour
sont là.

Mais l'envoi n'est pas silencieux pour autant, sur trois canaux :

- une **ligne de journal** dédiée, `rapport quotidien : NON PARTI — <motif>` ;
- le **code de sortie**. `reported()` exige un run conclu, ses alertes parties
  **et** son rapport parti ; le point d'entrée sort en 1 sinon, et le
  déclencheur extérieur le voit rouge.
- le **ping du healthcheck**, qui part sans son marqueur : updown.io lit `DOWN`,
  et le corps du pulse dit `rapport_non_parti=oui`.
  [healthcheck.md](healthcheck.md) §4.

Les deux derniers sortent du **même prédicat**, `toutParti` dans `daily.ts`, et
c'est délibéré : le code de sortie se lit sur la machine, le marqueur se lit chez
updown.io, et un opérateur qui verrait `UP` d'un côté et rouge de l'autre ne
saurait pas lequel croire. C'est aussi ce qui impose l'ordre du run — **alertes,
rapport, ping** : la seule façon de dire qu'un rapport n'est pas parti est
d'avoir essayé de l'envoyer d'abord.

Ce qui n'est **pas** fait : pousser une alerte. Le catalogue des sept événements
n'a pas d'entrée pour « rapport non envoyé », et en détourner une — `JOB_FAILED`
pousserait « une exception a échappé au run » — dirait quelque chose de faux sur
le canal le plus urgent, celui qui traverse le mode « ne pas déranger ». Le code
de sortie et le pulse, eux, ne mentent pas.

La garantie « ne rejette jamais » vit dans `src/adapters/mailer.ts`, en un seul
endroit, comme celle de `notifier.ts` : le run n'entoure l'envoi d'aucun `try`.

## 3. La distance au prochain déclenchement

C'est « l'information la plus utile du rapport : elle dit quand quelque chose va
se passer » (§9). C'est aussi **la seule valeur que le noyau ne produit pas** :
`decide()` dit si la bande est franchie, jamais de combien il s'en faut. Donc la
seule qui puisse être fausse sans qu'aucun test du noyau ne bronche, d'où
`bandDistance` exportée et sondée aux bornes, des deux côtés.

Elle s'exprime **sur l'axe de la bande**, pas en variation de prix : une marge de
poids en points de pourcentage, une marge de ratio en unités de ratio. Convertir
en « de combien la crypto doit bouger » est une seconde métrique, utile mais non
livrée : elle est indéfinie dès que la ligne crypto est vide, et une promesse
plus modeste et entièrement vraie vaut mieux qu'une promesse partiellement
vérifiée.

Trois cas, tranchés ici parce que le §9 ne les tranche pas :

| Position | Statut rendu | Ce que le rapport affiche |
|---|---|---|
| Dans la bande | `INSIDE` | la plus courte des deux marges, et la borne qu'elle désigne |
| **Exactement sur une borne** | `INSIDE`, `onEdge` | « sur la borne — la bande est fermee, le moindre pas au-dela declenche » |
| **Déjà hors bande** | `CROSSED` | « franchie — X au-dela de la borne » : le dépassement, pas une distance |

**Sur une borne, rien n'est encore déclenché.** Les bornes sont dans la bande
(C6) : `decide()` tire strictement sous la borne basse et strictement au-dessus
de la haute, jamais dessus. Rendre `CROSSED` avancerait le déclenchement d'un
jour ; afficher « 0.00 pt » sans le drapeau laisserait croire à un arrondi.

**Déjà hors bande, il n'y a plus de distance à parcourir.** Afficher zéro
confondrait « au bord » et « dehors », qui appellent des lectures opposées :
l'un annonce, l'autre constate. La valeur utile devient alors le dépassement.

À égalité parfaite des deux marges, c'est la borne **basse** qui est désignée.
Choix arbitraire mais déterministe : un rapport se rejoue à l'identique.

Le garde-fou qui tient tout cela n'est pas une relecture : `bandDistance` écrit
les mêmes comparaisons que `locate()` — `lt` et `gt`, jamais `lte` ni `gte` — et
un test confronte son verdict à celui de `decide()` sur le même état, aux deux
bornes et de part et d'autre. Une inversion ferait diverger les deux.

## 4. Le P&L est un TWR, jamais une variation de valeur

Un apport de 10 000 USDC se lirait sinon comme une performance : c'est l'objet du
critère C27 de la phase 0.

- **Cumulé** : l'indice de croissance moins 1. L'indice vaut 1 à la première
  photo et ne bouge que des rendements, flux exclus — `indice - 1` *est* le TWR
  depuis l'origine, au même titre que `timeWeightedReturn` rend son produit moins
  1. Changement d'unité, pas second calcul.
- **Du jour** : le quotient de deux indices consécutifs, moins 1. Les deux sont
  chaînés flux exclus, donc leur quotient l'est aussi.

Le P&L du jour demande donc la photo de la veille. Elle est **strictement
antérieure** ou il n'est pas rendu : un second run du même jour relit la photo du
jour, le quotient vaudrait exactement 1, et le rapport annoncerait une journée
plate qui n'a pas eu lieu. Sans photo de référence, la case dit « indisponible »
et la note dit pourquoi — elle ne se replie jamais sur la valeur brute.

## 5. Ce que le rapport ne peut pas dire, et pourquoi

Une métrique absente se dit absente, **avec son motif**, jamais par un zéro : un
Sharpe à 0 se lirait « performance neutre constatée », un drawdown à 0 se lirait
« tout va bien ». Les motifs viennent de `benchmarkGaps`, pas d'une phrase
inventée par le rendu.

Quatre absences sont structurelles en phase 1 :

- **Max drawdown et Sharpe du portefeuille.** La photo porte l'indice et son
  sommet, pas la série ; ni le pire recul passé ni un écart-type ne s'en lisent.
  Ce qui est rendu, et nommé comme tel, est le **recul actuel depuis le plus
  haut** — celui que l'alerte du §6 applique. Ce n'est pas un max
  drawdown, et l'appeler ainsi serait faux.
- **Courbes ladder et DCA.** `snapshot.ts` ne les écrit pas. C'est un écart
  assumé avec le §9 de la spec, traité à part en section 6 : le rapport le dit
  dans le tableau de comparaison, pas seulement ici.
- **Les deux fenêtres ne coïncident pas.** Les hold sont dérivés de la fenêtre
  OHLCV du run ; l'indice du portefeuille est chaîné depuis la première photo.
  Tant que le système n'a pas tourné aussi longtemps que la fenêtre, les colonnes
  mesurent des périodes différentes. Le rapport le dit sous le tableau plutôt que
  d'aligner deux chiffres qui ne se comparent pas.
- **Aucune version texte.** Le courrier est HTML seul. Une alternative `text/plain`
  aiderait la délivrabilité ; elle n'est pas livrée.

## 6. Écart assumé avec le §9 : ni courbe ladder, ni courbe DCA

### La divergence

| Source | Ce qui est dit, ce qui est fait |
|---|---|
| `docs/specs/ubac-rebalance.md` §9 | « Comparaison au hold BTC, au hold 50/50, au **ladder shadow** et au **DCA shadow**. » |
| `docs/specs/ubac-rebalance.md` §4, `snapshots.benchmarks` | `{hold_btc, hold_5050, ladder, dca}` |
| `src/jobs/snapshot.ts` | écrit `hold_btc` et `hold_5050` ; les clés `ladder` et `dca` sont **absentes**, pas nulles |
| `src/report/daily-report.ts` | rend les quatre lignes ; les deux ombres portent leur raison à la place des chiffres |

### Pourquoi les deux courbes ne sont pas écrites

**En phase 1, aucune stratégie ne place d'ordre.** Les trois portefeuilles
simulés seraient donc le portefeuille réel, au centime près, et trois courbes
identiques feraient lire une comparaison là où il n'y en a aucune. Le §9 attend
quatre comparaisons parce qu'il décrit un système qui exécute ; tant qu'il
observe, deux d'entre elles n'ont rien à comparer.

Rendre ces colonnes serait **pire que de ne pas les rendre** : une comparaison
fausse, affichée comme une information de confiance sur un téléphone. Un
opérateur qui lit « ladder +25,00 % » à côté de « portefeuille +25,00 % » en
conclut que sa stratégie fait jeu égal avec son benchmark, alors qu'il regarde
deux fois le même chiffre.

### Pourquoi le rapport le dit quand même, et dans le tableau

Une absence sans motif, à l'endroit où l'opérateur cherche l'information, se lit
comme une panne. Les deux lignes figurent donc **dans le tableau de
comparaison** — `Ladder (ombre)` et `DCA (ombre)` —, et la raison occupe les
trois colonnes de métriques :

```
Ladder (ombre) | sans courbe en phase 1 : aucune strategie n'execute,
                 son portefeuille simule serait le portefeuille reel
```

Ni chiffre, ni « indisponible » : « indisponible » annoncerait un trou de la
photo, réparable, alors que c'est une absence assumée. Leur **décision du jour**
figure bien au rapport, une section plus haut — ce qui est observable l'est.

Deux sondes tiennent cette affirmation dans `test/report/daily-report.test.ts` :
l'une constate que la mention est bien dans le tableau, entre les hold et les
notes ; l'autre qu'aucune courbe n'est fabriquée — les lignes d'ombre ne portent
aucun nombre, et planter une clé `ladder_twr` dans la photo ne change pas un
octet du rendu.

### Ce qui lèverait l'écart

Une **simulation des ombres au jour le jour** : faire tourner ladder et DCA sur
un portefeuille simulé propre à chacun, chaîné de photo en photo. C'est ce que
le rejeu historique fait déjà sur une période passée — `src/replay/engine.ts`,
résultats dans [resultats-phase-0.md](resultats-phase-0.md) ; l'amener dans le
run quotidien n'appartient pas à la phase 1. Le jour où ces courbes existeront, les
deux lignes devront prendre leurs chiffres, et la seconde sonde est ce qui le
rappellera.

`docs/specs/ubac-rebalance.md` n'est **pas** modifiée. Aligner la spec sur ce
choix est une décision de l'opérateur, pas un ajustement technique de ce lot :
la divergence est signalée ici, elle n'est pas tranchée ici.

## 7. Le rendu ne connaît pas le run

`eslint.config.js` interdit à `src/report/` d'importer `src/jobs/`, et la règle a
raison : un rendu qui importerait le run ne se testerait plus sans monter un run.
`CompletedRun` est donc une forme déclarée dans le rendu, que `DailyRunResult`
satisfait.

« Structurellement compatible » est exactement le genre de promesse qui devient
fausse en silence, alors elle est fermée par le typage et non par la convention :
`test/report/contrat-run.test-d.ts` assigne le résultat du run à la forme du
rendu, champ par champ et branche par branche, et refuse un run abandonné. Une
divergence fait échouer `make typecheck` chez celui qui l'a introduite.

Même motif pour les clés de `snapshots.benchmarks`, recopiées faute de pouvoir
être importées : un rapport qui lirait `holdbtc_twr` pendant que la photo écrit
`hold_btc_twr` n'afficherait pas une erreur, il afficherait « indisponible ». Un
test confronte les deux tables.

## 8. L'envoi : l'API HTTP, et le transport qu'on ne réécrit pas

`src/adapters/mailer.ts` fait un POST sur `https://api.brevo.com/v3/smtp/email`
et rien d'autre. Le corps porte cinq champs, et c'est **exactement la forme qui a
été éprouvée en réel** contre le compte de l'opérateur avant d'être écrite :

```json
{
  "sender": { "email": "<BREVO_SENDER>" },
  "to": [{ "email": "<BREVO_RECIPIENT>" }],
  "subject": "…",
  "htmlContent": "…",
  "tags": ["daily-report"]
}
```

Quatre choix, et leur motif.

**SMTP est écarté.** Le job tourne en serverless (§10) : une session SMTP ouvre
une connexion longue, négocie STARTTLS et attend des réponses ligne à ligne, sur
un port que la plupart des plateformes ferment en sortie. Aucune bibliothèque
SMTP n'entre dans ce dépôt.

**Le transport est `src/adapters/http.ts`, pas un second client.** Le bornage des
erreurs, le délai de 5 s et la garantie « ne rejette jamais » y vivent déjà,
relus — voir [alertes.md](alertes.md) §4. En écrire un second aurait doublé la
surface où une clé peut fuir, et c'est celui qui n'a pas été relu qui fuit. La
contrepartie est déclarée : `HttpOutcome` ne rend pas le corps de la réponse,
donc le `messageId` du 201 n'est pas lisible. Le statut suffit à dire « parti »
ou « pas parti » ; retracer un courrier précis se fait dans la console Brevo,
avec le tag.

**Un destinataire, dans une liste d'un élément.** Plusieurs destinataires seront
une décision, pas une conséquence de ponctuation — et une liste les rendrait
visibles les uns des autres sans qu'aucune ligne de code ne le dise.

**La clé ne sort que par l'en-tête `api-key`.** `mailer.ts` ne fabrique
**aucune** chaîne d'échec : le motif vient de `motifDe`, vocabulaire fermé de
quatre variantes, et le filet du `catch` rend une constante sans jamais lire ce
qui a été jeté. Les sondes de fuite de `test/adapters/mailer.test.ts` font
circuler une clé factice dans tout ce qu'un transport peut lever ou rendre, et
la cherchent partout — message, nom, cause, pile, propriétés non énumérables.

### Les trois variables

| Variable | Rôle | Forme exigée |
|---|---|---|
| `BREVO_API_KEY` | authentifie le POST | non vide |
| `BREVO_SENDER` | expéditeur, sur le domaine SPF/DKIM | une adresse |
| `BREVO_RECIPIENT` | destinataire | une adresse, une seule |

Les deux dernières sont un **écart assumé avec le §10**, qui ne fige que la clé :
une clé d'API ne dit ni de qui part le courrier ni à qui il va. Même traitement
que `NTFY_URL` et `NTFY_TOPIC` ([alertes.md](alertes.md)), et même conséquence —
`.env.example` les porte sans valeur, et `loadConfig()` refuse de démarrer sans
elles.

Le contrôle de forme n'est pas cosmétique : Brevo refuse **l'envoi entier** sur
une adresse mal formée. Une virgule à la place d'un point ne donne pas un
rapport mal adressé, elle donne un rapport perdu, et la différence ne se lit que
dans un code HTTP. Le message d'erreur nomme la variable et **ne cite jamais sa
valeur** : une adresse est une donnée personnelle, et un message d'erreur finit
dans un journal.

## 9. Le lexique : le rapport porte ses propres définitions

L'opérateur lit le rapport sur son téléphone et ne sait pas ce que veulent dire
P&L, TWR, Sharpe, borne ou jambe. Le rapport porte donc les définitions de son
vocabulaire **dans le corps du courrier**, sans rien à ouvrir ailleurs.

### Une section unique, en dernier

Une seule section « Lexique », après « Métriques indisponibles », donc en
dernier. Aucune glose dans les tableaux, aucune ligne sous les titres de section.

La lecture littérale — une glose à côté de chaque terme — a été écartée, et pour
une raison mesurable : le tableau « Comparaison » a quatre colonnes dans 520 px,
« Décision du jour » en a cinq. Un en-tête `Max drawdown (pire recul subi depuis
un sommet)` triple la largeur de sa colonne et fait déborder le tableau
horizontalement sur un téléphone — il casse précisément la lecture qu'on
cherchait à réparer. Et une glose répétée à chaque occurrence, tous les jours,
transforme un rapport lu en trente secondes en une page qu'on cesse d'ouvrir :
la définition sert les premiers jours, la donnée sert tous les jours.

Conséquence traitée et non subie : **ce qui est en dernier est ce que Gmail coupe
en premier**, au-delà d'environ 102 ko. C'est la raison d'être de la borne du
graphe (section 10) et de la sonde qui rend un rapport sur 5 000 photos.

### Ce que le lexique couvre, et comment on le sait

La règle est une règle d'appartenance, pas un compte : **le lexique définit tout
terme que le corps du rapport imprime et qui n'est pas du français courant.**

Vingt entrées fixes, présentes chaque jour parce que les titres de section et les
en-têtes de colonne qui les portent le sont. Et des entrées **conditionnelles**,
rendues seulement quand le rapport du jour imprime ce qu'elles définissent : une
par valeur de `Trigger` réellement imprimée, une par `RejectionCode` réellement
imprimé, « alerte de drawdown » quand l'encadré est présent (un jour d'alerte, pas un jour déjà signalé), « etat interne
resynchronise » quand celui de CV15 l'est, et la convention de nommage
des clés de la photo quand le tableau des trous l'est. Gloser les neuf codes de
refus tous les jours serait neuf lignes de bruit pour des rejets qui n'arrivent
pas en phase 1.

**Le terme d'une entrée est ce que le corps imprime**, et non le nom savant de la
chose : un opérateur qui bute sur la colonne « Risque » cherche « risque », pas
« verdict de la couche de risque ». Ce n'est pas seulement de l'ergonomie, c'est
ce qui rend la règle vérifiable — une sonde relit le corps rendu et **refuse une
entrée morte**, c'est-à-dire un mot défini que le rapport n'imprime nulle part.

Deux entrées de la liste de cadrage sont donc nommées par ce que le rapport
affiche plutôt que par leur libellé de spec : « poids » définit aussi les
colonnes Cible et Écart, et « hold » couvre Hold BTC et Hold 50/50. Le compte de
vingt est inchangé ; ce qui change est le mot sous lequel on les cherche.

### L'exhaustivité est tenue par le typage, pas par la relecture

Les deux vocabulaires fermés du noyau sont portés par des `Record<Trigger,
string>` et `Record<RejectionCode, string>`. **Un code ajouté au noyau sans sa
glose fait échouer `make typecheck` chez celui qui l'ajoute**, pas chez le
lecteur du rapport six mois plus tard. C'est le même motif que
`test/report/contrat-run.test-d.ts`.

Le texte vit dans `src/report/lexique.ts`, pur, importé par le rendu. Pas dans un
Markdown lu à l'exécution : ce serait une IO dans un rendu qui n'en a aucune.
Il est **sans accent**, comme tout le corps, et la sonde couvre le lexique
complet — codes de refus compris, que le rendu n'imprime jamais en phase 1.

**Ce qui reste ouvert** : le lexique ne peut pas être prouvé complet dans les
deux sens. Les `reason` du noyau sont du texte libre, citées telles quelles, et
peuvent contenir un mot que le lexique ne couvre pas. Aucun test ne peut le
dire ; c'est un point de relecture.

## 10. Le graphe du TWR cumulé, en cellules de tableau

« Comment le portefeuille a évolué depuis le début — une courbe, pas un
chiffre. » Le graphe a sa propre section, « Evolution du portefeuille (TWR
cumule) », en **troisième bloc** : après l'en-tête chiffré et la distance au
prochain déclenchement, avant la décision du jour. C'est ce que l'opérateur voit
à l'ouverture du courrier, sans faire défiler.

Il était d'abord rendu dans « Comparaison », entre le titre et le tableau, comme
l'histoire de la ligne « Portefeuille » ; la spec du rapport lisible
(`docs/specs/ubac-rapport-lisible.md`, R7) laissait cette place ouverte en
première incertitude, à trancher sur un vrai courrier. L'opérateur l'a tranchée
le 2026-10-10 : remonté en troisième bloc pour qu'il apparaisse dès l'ouverture.
La distance au prochain déclenchement garde la deuxième place que le §9 lui
donne. Le tableau de comparaison reste où il était, sans le graphe.

### Ce qu'il trace, et ce qu'il ne trace pas

La série tracée est `portfolio_twr_index - 1`, en pourcentage signé — exactement
l'unité de la case « P&L cumulé (TWR) » de l'en-tête. **La valeur totale en USDC
n'est pas tracée** : un apport de 10 000 USDC dessinerait une marche que l'œil
lit comme une performance, et c'est le critère C27 — la même raison pour laquelle
le P&L du rapport est déjà un TWR.

Ce n'est pas une déclaration d'intention. La série arrive dans une forme
**réduite à deux champs**, `runDate` et `benchmarks` : le rendu n'a aucun moyen
de lire une valeur totale, et une sonde double `totalValue` sans changer un octet
du graphe.

Une courbe de valeur totale reste possible plus tard, à condition d'être nommée
pour ce qu'elle mesure et tracée **à côté** de l'autre, jamais à sa place.

### Pourquoi des cellules, et pas une image

| Technique | Pourquoi elle est écartée |
|---|---|
| **SVG en ligne** | Gmail supprime `<svg>` du corps. Le graphe disparaîtrait chez le seul lecteur du rapport sans laisser de trace : ni erreur, ni case vide, rien. |
| **Image distante** | Bloquée par défaut par la plupart des clients mobiles, et il faudrait héberger quelque part une image de la performance du portefeuille derrière une URL que le client appelle en clair — une fuite de donnée patrimoniale pour un ornement. |
| **Pièce jointe CID** | Le corps de l'API Brevo `/v3/smtp/email` n'a pas de champ d'identifiant de contenu : la pièce arriverait **attachée**, donc un fichier à ouvrir, ce que la lecture sur téléphone ne fait pas. |
| **Cellules de tableau** *(retenue)* | Rien à charger, rien à autoriser, aucune dépendance, et le rendu reste une chaîne que le test compare caractère par caractère. |

Un `<tr>` de `<td>` alignés en bas, chacun portant un bloc de hauteur fixée en
pixels et de couleur de fond — verte au-dessus de zéro, rouge en dessous. La
règle de la section 2 — « ni feuille de style, ni image, ni police distante » —
est **tenue telle quelle** plutôt qu'assouplie : une sonde cherche `<img`,
`<svg`, `background-image`, `url(` et toute URL absolue dans le rapport entier.

### Tout l'historique, avec une résolution qui décroît

« Sans plafond » se lit comme **aucune troncature de la période** — le graphe
montre toujours depuis la première photo — et non comme « une colonne par photo
pour toujours », qui ne tiendrait ni dans 520 px ni sous la coupure de Gmail.

`MAX_COLONNES` vaut 90 : 90 barres de 4 px plus 1 px d'écart tiennent dans les
~496 px utiles. Tant que le nombre de photos `N` lui est inférieur ou égal, une
colonne par photo ; au-delà, les photos sont groupées par paquets consécutifs de
`k = ceil(N / MAX_COLONNES)` et chaque colonne porte **la dernière valeur de son
paquet**, jamais une moyenne : l'indice est un niveau, et moyenner des niveaux
aplatit la courbe qu'on veut voir. Le dernier paquet peut être incomplet ; sa
dernière valeur reste la photo la plus récente, ce qui est la propriété qui
compte.

Le nombre de colonnes est donc **borné pour toujours**, et avec lui la taille du
HTML. Une agrégation hebdomadaire a été envisagée et écartée : elle ne borne
rien, elle repousse — 104 colonnes après deux ans, 520 après dix, et le problème
reviendrait identique quand plus personne ne regarderait.

L'axe est indexé par **photo**, pas par date : deux colonnes voisines ne couvrent
pas forcément la même durée si un run a sauté. Compromis assumé — un axe
calendaire demanderait des trous et une convention d'interpolation —, et la note
donne le nombre de photos et les deux dates extrêmes, ce qui suffit à repérer un
historique troué.

### L'échelle part du minimum, et la note le dit

Un indice qui varie entre 1,00 et 1,05, tracé depuis zéro, donne quatre-vingt-dix
barres identiques. L'échelle couvre donc le minimum et le maximum de la fenêtre
tracée.

Contrepartie assumée et **compensée** : une échelle qui n'est pas ancrée à zéro
exagère visuellement le bruit, et une variation de 0,3 % peut remplir la hauteur.
La note sous le graphe donne donc les deux bornes en pourcentage signé, de sorte
que l'amplitude réelle ne soit jamais ambiguë. Elle donne aussi le nombre de
photos, les deux dates extrêmes, la résolution (« 1 colonne = k photo(s) ») et le
compte des colonnes vides.

La barre du minimum garde **un pixel** : à hauteur nulle, elle serait
indiscernable d'une colonne vide, qui dit tout autre chose.

### Les cas limites se disent, ils ne se devinent pas

| Cas | Ce que le rapport fait |
|---|---|
| Zéro ou une photo | aucun graphe, une phrase nommée à la place. Un cadre vide, ou une colonne unique pleine hauteur, se lirait comme un rendu cassé |
| Aucune photo ne porte l'indice | idem : une phrase, pas un cadre vide |
| Photo sans `portfolio_twr_index`, ou valeur non finie | colonne **vide**, jamais interpolée, jamais mise à zéro — la règle de la section 5 — et la note les compte |
| Série strictement plate | colonnes de hauteur égale, la note le dit, et aucune division par zéro |
| Second run du même jour | exactement le même graphe : même nombre de colonnes, mêmes hauteurs, même note |

### La lecture est faite au milieu du run, pas juste avant l'envoi

Le graphe a besoin de la série des `portfolio_twr_index`, que seule la table
`snapshots` porte. `UbacDatabase` expose donc une opération de plus,
`snapshotSeries()`, qui rend la série ordonnée de la plus ancienne à la plus
récente, réduite aux deux colonnes utiles. Elle **ne remplace pas**
`latestSnapshot()`, que la réconciliation appelle aussi pour ses positions :
dériver l'une de l'autre ferait entrer un lot intégré dans le périmètre.

Elle est appelée à l'**étape 4bis**, là où `latestSnapshot()` l'est déjà, et son
résultat est porté jusqu'au rendu comme `previousSnapshot` l'est. C'est une
objection contre la première idée, qui était de lire juste avant `deliverReport`
— c'est là qu'on s'en sert. Mais le rapport part **après** que tout est écrit
(section 2 ter), et une lecture de base à cet endroit peut lever : une exception
après les écritures transformerait un run réussi en `JOB_FAILED`, pour un graphe.
À l'étape 4bis, une panne de base doit de toute façon arrêter le run, et elle ne
ment sur rien.

**Le point du jour n'est pas relu, il est composé.** La série lue s'arrête à la
veille — la photo du jour part à l'étape 7, après la lecture — et le rendu y
ajoute le point du jour, qu'il tient déjà de `run.runDate` et `run.benchmarks`.
Si le dernier point lu porte la date du run — second run du même jour — il est
**remplacé**, pas ajouté, ce qui rend l'identité des deux runs vraie par
construction, sans qu'aucune condition ne le dise.

Le rendu, lui, reste pur : il reçoit la série comme il reçoit le reste, dans
`DailyReportInput`. Aucune IO, aucune horloge, aucun import de `src/jobs/`.

**Ce qui reste ouvert** : sans plafond, la requête relit toutes les photos chaque
jour — 365 lignes après un an, 3 650 après dix. Deux colonnes par ligne, c'est
négligeable pour un job quotidien. Le jour où un plafond serait nécessaire, ce
sera une décision, pas un ajustement technique.

## 11. Les derniers mouvements : un historique court, pas le flux du jour

Demande de l'opérateur : voir dans le courrier quotidien les derniers mouvements
de trésorerie et d'ordres, **en un seul tableau de huit lignes au plus**. La
section **« Derniers mouvements »** fusionne les dernières lignes de
`cash_flows` — **apports et retraits** — et les derniers **ordres exécutés**,
du plus récent au plus ancien, quelle que soit leur date (plan
`ubac-journal-mouvements`, critères J1 à J9).

Elle succède à la liste des seuls flux (#76), qui succédait elle-même aux trois
derniers apports (#73).

| Colonne | Flux | Ordre exécuté |
|---|---|---|
| Date | jour UTC d'`occurred_at` | jour UTC de `settled_at`, ou de `created_at` tant que l'ordre est ouvert (D4) |
| Mouvement | `Apport` ou `Retrait` | `Achat BTC`, `Vente ETH`… ; suivi de `(en cours)` si l'ordre est encore au carnet (`PARTIAL`) |
| Montant | USDC signé, tel qu'enregistré | `filled_qty × filled_price`, **hors frais** (D5), négatif pour un achat, positif pour une vente (D2) |
| Detail | la note, un tiret si personne ne l'a dite | `<qty> <actif> a <prix> USDC, frais <frais> USDC` ; `frais inconnus` tant qu'ils ne sont pas lus |

**Le montant est vu du cash** : un retrait ou un achat fait sortir de l'USDC et
est négatif, un apport ou une vente en fait entrer et est positif. Un achat de
0,01 BTC à 41 230 USDC s'affiche `-412.30 USDC`.

**Seuls les ordres exécutés y figurent** (D1) : `filled_qty > 0`, pour la partie
réellement exécutée. Un ordre annulé après une exécution partielle compte pour
sa partie exécutée ; un ordre rejeté, ou annulé sans rien d'exécuté, n'y est
pas. La section « Ordres du jour » reste inchangée (D3) : elle est le détail du
jour, rejets et ordres non exécutés compris.

| Cas | Ce que la section affiche |
|---|---|
| au moins un mouvement | un tableau `Date / Mouvement / Montant / Detail`, huit lignes au plus, puis une note qui rappelle l'ordre, le signe vu du cash, le montant hors frais et le sens de `(en cours)` |
| aucun mouvement | la ligne « Aucun mouvement enregistre. » |
| une des deux lectures en échec | « Les derniers mouvements n'ont pas pu etre lus : <motif>. Le reste du rapport n'en depend pas. » |

**Toujours visible, quelle que soit la date des mouvements.** Un apport d'il y a
six mois y figure encore tant que huit plus récents ne l'ont pas remplacé. Ce
n'est donc pas la liste des flux tombés depuis la photo précédente. Et la
section ne disparaît jamais, ni sans mouvement ni en panne : une section qui
disparaît ne dit pas laquelle des trois situations est vraie.

**« Enregistrés », pas « détectés ».** Un flux arrive dans `cash_flows` par une
écriture — de l'opérateur, du convoyeur, d'une détection demain — et la section
ne prétend pas savoir laquelle.

### Chaque source est bornée dans sa requête, la fusion est dans le rendu

`UbacDatabase.latestCashFlows(limit)` trie `occurred_at` décroissant, départagé
par l'identifiant. `UbacDatabase.latestExecutedOrders(limit)` lit les ordres où
`filled_qty > 0` **et** `filled_price` non nul — une ligne ancienne sans prix
moyen n'a pas de montant —, triés `coalesce(settled_at, created_at)` décroissant
puis `client_order_id` décroissant. Les deux bornent à `limit` **en SQL**, et
aucun montant ne passe par un flottant. `test/adapters/db.test.ts` les sonde
contre Postgres (`make test-db`) : ordres `FILLED`, `PARTIAL`, `CANCELLED`
partiel, `CANCELLED` vide, `REJECTED`, ouvert vide et exécuté sans prix — seuls
les trois premiers reviennent, dans l'ordre de D4 —, puis la borne.

Le run demande `DERNIERS_MOUVEMENTS` (8) lignes **à chaque source** : les huit
plus récents des deux sources confondues sont forcément parmi les huit plus
récents de chacune. La fusion, le tri par instant et la coupe à huit sont la
fonction pure `journal()` du rendu ; à instant égal, le flux passe avant
l'ordre, puis l'identifiant décroissant, comme dans la base. Le résultat ne
dépend pas de l'ordre reçu.

### Lue à l'étape 4bis, mais sa panne ne coupe pas le run

La lecture a lieu au même endroit que `snapshotSeries()` (section 10), et pour
le même motif : avant toute écriture. Elle en diffère sur un point, voulu : **une
panne de `latestCashFlows()` ou de `latestExecutedOrders()` ne fait pas échouer
le run.** Les deux lectures partent ensemble dans `lireMouvements()`
(`src/jobs/daily.ts`) ; la panne de l'une est rattrapée, journalisée
(`derniers mouvements non lus : <motif>`), et revient en valeur —
`{ status: 'UNREADABLE', reason }` — jusqu'au rendu, qui la dit à la place du
tableau. **Pas de tableau à moitié** : un journal sans ses ordres, ou sans ses
flux, serait faux sans le dire. Le reste du run, décisions, photo, courrier et
ping, n'en dépend pas ; la carence du déclencheur A, elle, lit
`recentCashFlows()`, qui reste fatale en panne.

Le rendu reste pur : il reçoit `movements` dans `DailyReportInput`, champ
**obligatoire** — une entrée absente ne dirait pas si la liste est vide ou si
personne ne l'a lue. `test/report/contrat-run.test-d.ts` (V6 ter) ferme la
compatibilité entre `DailyRunResult.latestMovements` et ce champ, et entre les
deux enregistrements de la base et leurs formes du rendu.

Le terme « mouvement » est une entrée fixe du lexique (section 9) : un apport ou
un retrait d'USDC, ou un ordre exécuté en tout ou en partie, montant vu du cash.
La glose du refus `REBALANCE_TOO_LARGE` parle désormais d'« un seul
rééquilibrage » et non d'« un seul mouvement », pour ne pas croiser ce sens.

## 12. Les couleurs : elles redoublent, elles n'apprennent rien

Demande de l'opérateur : « plus de couleurs dans le mail pour que ce soit plus
lisible ». Le design est dans [design/rapport-couleurs/](design/rapport-couleurs/)
(la page, et son README qui porte les décisions A à E et prévaut sur le bloc
« Décisions (en attente) » de la page). Le lot s'est écrit en trois temps : le
harnais d'abord, puis les couleurs de l'en-tête, des tableaux et du graphe, enfin
celles qui signalent ce qui demande l'attention (alerte, ordres anormaux, bande
proche).

**La règle : la couleur redouble un signe, un mot ou un chiffre déjà imprimés.
Jamais seule.** Un lecteur qui ne distingue pas les teintes, un client qui les
écrase ou un affichage en niveaux de gris lit le même rapport. Le vert et le
rouge pleins (`#1e7a46`, `#b3261e`) sont réservés à la performance ; l'ambre dit
« à surveiller », le rouge pâle « anormal » (verdict refusé, bande franchie, ordre
qui n'a pas abouti normalement, alerte de drawdown), le vert pâle « accepté », le bleu
« information ».

Elle n'ajoute que **quatre expressions** au texte (décision C) : « ALERTE — »
devant le texte de l'alerte de drawdown, « — proche » au bout de la distance à une borne
de moins de 2 points (de 0,10 pour le ratio), « ! » après un écart d'allocation
d'au moins 5 points, et la phrase de l'encadré ATTENTION. Le lexique n'en glose
aucune : aucune n'est un terme du rapport.

### Ce qui est coloré

Tout est en ligne, `style="…"`, en `#rrggbb` ; ni `<style>`, ni classe. Une
couleur de case de tableau est posée sur le `<td>`, jamais dans un `<span>` : le
`<span>` ne sert qu'au texte au fil d'une cellule ou d'une phrase (un nombre
signé, la pastille d'un verdict, la note « Recul actuel »).

| Quoi | Fond | Texte | Redoublé par |
| --- | --- | --- | --- |
| Nombre signé positif (P&L jour et cumulé, TWR et max drawdown des holds, recul actuel) | — | `#1e7a46` gras | le signe `+` |
| Nombre signé négatif | — | `#b3261e` gras | le signe `-` |
| Nul, « indisponible », ombre sans courbe | — | `#5a6472` | le chiffre `0.00`, le mot |
| ACCEPTED | `#e3f3e9` | `#14532d` gras | le mot |
| REJECTED:codes | `#fdecec` | `#8a1c12` gras | le mot et les codes |
| Trigger `NONE`, ligne d'ombre, jambes et motif d'une production sans décision | — | `#5a6472` | le mot `NONE`, « (ombre) » |
| Écart d'allocation d'au moins 5 points (décision A) | `#fff4db` | `#4d3500` gras | la marque « ! » |
| Distance à moins de 2 points (ratio : 0.10) de la borne, ou exactement sur la borne (décision B) | `#fff4db` | `#4d3500` gras | « — proche » ; « sur la borne » |
| Distance « franchie — … » | `#fdecec` | `#8a1c12` gras | le mot « franchie » |
| Distance « indisponible — … » | — | `#5a6472` | le mot |
| Compte nul du tableau des ordres, frais réels à `0.00 USDC` | — | `#6b7482` | le chiffre `0` |
| `Non execute` et `Rejete (post-only)` non nuls (compte, et état du détail) | `#fff4db` | `#4d3500` gras | le libellé |
| `Rejete (autre motif)` et `Statut non lu` non nuls (compte, et état du détail) | `#fdecec` | `#8a1c12` gras | le libellé |
| Encadré ALERTE (drawdown) | `#fdecec`, barre `#c0392b` | `#5c1410` | le mot « ALERTE — » |
| Encadré ATTENTION (ordre anormal) | `#fff4db`, barre `#c98a00` | `#4d3500` | sa phrase |
| Titre de section | `#eef1f5`, barre `#2c6aa0` | `#16191d` | le titre |
| En-tête de tableau | `#f3f5f8` | `#5a6472` | — |
| En-tête de « Métriques indisponibles » | `#fff4db` | `#4d3500` | le titre de la section |
| Ligne Portefeuille de la comparaison | `#f3f5f8` | `#16191d` gras | le libellé |
| Barre du graphe, hausse / baisse (décision E) | `#1e7a46` / `#b3261e` | — | rien (voir plus bas) |

Le Sharpe n'est pas coloré : ce n'est ni un gain ni une perte. Les trois chiffres
de l'en-tête sont en 20 px, leurs libellés en 13 px ; le sujet du courrier est
inchangé.

**La couleur se juge sur le chiffre imprimé.** Un nombre qui s'imprime
`+0.00 %` est gris, qu'il vaille 0 ou 0,0000499 : la valeur est arrondie à
l'échelle d'affichage, dans le même mode que `toFixed`, avant d'en lire le signe.
De même l'écart d'allocation, lu sur les poids à 4 décimales : 4,9949 s'imprime
`4.99` et reste neutre, 4,995 s'imprime `5.00` et passe à l'ambre. Le seuil de
5 points est une constante du rendu, pas un paramètre de la stratégie. Aucun
fond n'est posé sur le corps (décision D) ; la case vide qui ouvre l'en-tête de
la comparaison n'en pose pas non plus.

**« Proche » se juge sur la marge imprimée** (décision B), à l'échelle de son
texte : 4 décimales de poids pour le cash (`2.00 pt`), 4 décimales de ratio. Une
marge imprimée `2.00 pt` n'est jamais proche, même si elle vaut 1,995 ; `1.99 pt`
l'est. Le seuil est strict : moins de 2 points, moins de 0.10 de ratio, deux
constantes du rendu. Exactement sur la borne, la case est ambre sans suffixe : le
texte dit déjà « sur la borne ».

La marge imprimée est l'écart exact arrondi, pas la différence des deux poids
imprimés : un poids USDC de 0,31005 s'imprime `31.01 %` et sa marge `2.00 pt`,
alors que 33,00 − 31,01 donnerait 1,99.

**Les ordres.** La couleur d'un compte ou d'un état se pose sur le `<td>` et
jamais dans un `<span>`, et la case du libellé reste nue : le texte d'une cellule
est son premier contenu, ce que `test/jobs/daily.test.ts` lit. L'encadré
ATTENTION suit le détail des ordres et précède la note ; il n'existe que si un
ordre est `Rejete (autre motif)` ou `Statut non lu` — jamais pour un
`Non execute` ou un refus post-only seuls, ni sans ordre. Il ne lit pas les
mouvements : des mouvements illisibles, à eux seuls, ne le font pas paraître, et
un statut non lu le même jour le fait paraître quand même.

### Trois preuves, sur le HTML rendu et non sur les constantes

`test/report/rendu-html.ts` lit le courrier tel qu'il part, balise par balise, et
`test/report/daily-report.test.ts` (bloc S6) le fait sur chaque cas d'une
matrice de rendus — le jour nominal à 2,00 points de la borne, « proche »,
exactement sur la borne, bande franchie avec un écart d'allocation à 4,99, 5,00 et
au-delà, les six états d'ordre, alerte de drawdown, resynchronisation, recalcul au mid,
verdict refusé, états dégradés, distance indéfinie.

1. **Structure.** Ni `<style`, ni `class=`, ni `<script`, ni `<img`, ni
   `background-…` (`background-color`, `background-image`), ni `bgcolor=` — un
   fond ne se pose que par `background:` — ; le `style` est lu entre guillemets
   doubles ou simples, et refusé sans guillemets ; toute
   valeur de `color` et de `background` est un `#rrggbb` en minuscules ; un
   élément qui pose un fond et contient du texte pose aussi sa couleur ; un fond
   sans texte n'existe que sur une barre du graphe. Les balises sont suivies avec
   une pile : une fermeture qui ne correspond pas fait échouer le parcours.
2. **Contraste.** Chaque texte non vide est mesuré avec sa couleur et son fond
   effectifs — ceux de l'ancêtre le plus proche qui les déclare, sinon `#16191d`
   sur `#ffffff` — et doit tenir 4,5:1 (WCAG AA). `#777777` sur blanc, à 4,48:1,
   est refusé par une sonde. Une barre du graphe doit tenir 3:1 sur blanc
   (élément non textuel).
3. **Texte inchangé.** Pour chaque cas de la matrice, le texte du rapport
   (`lignes()`) est enregistré dans `test/report/__snapshots__/texte/<cas>.txt`
   **avant** toute couleur ; après, il doit s'y retrouver, une fois retirées les
   quatre expressions ci-dessus (`sansMotsAjoutes()`, une liste fermée dont
   chaque règle est ancrée sur la forme de sa ligne). Ces
   fichiers sont générés, et ne se relisent pas : ils se régénèrent à
   l'identique tant que le texte ne bouge pas.

### Ce que la preuve ne couvre pas

- **Le mode sombre automatique des clients** (Gmail, Apple Mail). Décision D :
  aucun fond n'est posé sur le corps — la recommandation de la maquette,
  `background:#ffffff`, est refusée, le courrier garde le fond que le client lui
  donne. Le contraste est donc prouvé sur la paire par défaut `#16191d` sur
  `#ffffff`, et **la lisibilité en mode sombre est un risque non vérifié**, à
  contrôler sur un vrai téléphone avant de la tenir pour acquise.
- **Le signe d'une barre du graphe** n'est porté que par sa couleur
  (`#1e7a46` / `#b3261e`). Exception assumée (décision E) : le signe est imprimé
  ailleurs, dans la case « P&L cumulé » et dans l'échelle de la note.
