# Ubac : agent de rééquilibrage crypto

Version 2.0 · OLA Alpine Solutions · Olivier Laurendeau

> Changement majeur depuis la v1 : la stratégie de production passe du **ladder à ancre** au **rééquilibrage à bandes**. Le ladder est conservé en shadow comme benchmark. La table `strategy_state` disparaît.

---

## 1. Objectif

Maintenir une allocation cible entre BTC, ETH et USDC sur Coinbase Advanced Trade, avec rééquilibrage automatique quand une ligne sort de sa bande de tolérance. Exécution quotidienne, garde-fous déterministes, rapport par email.

Le rééquilibrage à bandes formalise ce que l'historique d'ordres manuels 2024-2026 faisait déjà d'instinct : acheter quand le poids crypto baisse, alléger quand il monte. La version systématique supprime la décision discrétionnaire, qui était de l'aveu même de l'opérateur le maillon faible du dispositif côté vente.

### Non-objectifs

- Pas de LLM dans la boucle de décision.
- Pas de trading intraday, pas de levier, pas de vente à découvert.
- Pas de prédiction de marché, pas d'analyse de news.
- Pas d'interface web. Le rapport email et le CLI suffisent.

### Ce qui rend cette stratégie plus simple que le ladder

L'état de la stratégie **est le portefeuille lui-même**. Il n'y a rien à persister entre deux runs : on lit les soldes réels, on calcule les poids, on compare aux cibles. Toute la classe de bugs liés à une ancre désynchronisée disparaît. Et l'exposition est bornée par construction, alors qu'un ladder sans plafond peut vider le compte dans une baisse prolongée.

---

## 2. Architecture

```
src/
  core/            pur, zéro IO, 100 % testé
    strategy/      rebalance.ts (prod) | ladder.ts | dca.ts (shadow)
    risk.ts        validation déterministe des intentions
    portfolio.ts   poids, PRU, exposition
    benchmark.ts   hold, Sharpe, max drawdown
    types.ts
  adapters/
    coinbase.ts    ccxt, exécution + lecture de compte
    market.ts      OHLCV, historique
    db.ts          drizzle
    mailer.ts      Brevo
    notifier.ts    ntfy
  jobs/
    daily.ts       boucle principale
    reconcile.ts   réconciliation seule
    liquidate.ts   sortie propre vers USDC
```

`core` ne connaît que des interfaces et une horloge injectée. C'est ce qui rend le backtest gratuit : on rejoue le code de production avec un adapter de données historiques.

### Flux de décision

```
soldes réels (Coinbase) + prix du jour
        ↓
  Strategy.decide()  →  Intent[]        (vide dans le cas nominal)
        ↓
  Risk.validate()    →  Order[] | Rejection[]   (déterministe, non contournable)
        ↓
  Executor.place()   →  post-only limit, client_order_id déterministe
        ↓
  Reconcile          →  état réel du compte fait foi
```

`Risk.validate` n'a pas de mode bypass, même en dry-run.

---

## 3. Stack

| Composant | Choix | Note |
|---|---|---|
| Runtime | Node 22, TypeScript strict, ESM | job, pas de serveur |
| Base | Postgres (Neon, eu-central-1) | chaîne pooled |
| ORM | Drizzle | migrations via `drizzle-kit push` depuis le poste, jamais depuis le job |
| Validation | Zod | config et payloads exchange |
| Décimales | decimal.js | **aucun `number` flottant sur prix, quantités et poids** |
| Exchange | ccxt (Coinbase Advanced) | auth par clés CDP / JWT |
| Tests | Vitest | |
| Email | Brevo API HTTP `/v3/smtp/email` | pas de SMTP en serverless |
| Push | ntfy auto-hébergé | alertes uniquement |
| Hébergement | Scaleway Serverless Jobs (fr-par) | cron `0 7 * * *` en `Europe/Paris` (§8) ; `run_date` en jour UTC |
| CI/CD | GitHub Actions → Scaleway Container Registry | |

---

## 4. Modèle de données

Pas de table d'état de stratégie. Le portefeuille est l'état.

```sql
-- Journal immuable de chaque run, y compris les runs sans action
CREATE TABLE decisions (
  id               uuid PRIMARY KEY,
  run_date         date NOT NULL,
  strategy         text NOT NULL,           -- 'rebalance' | 'ladder' | 'dca'
  is_shadow        boolean NOT NULL,
  trigger          text NOT NULL,           -- 'NONE' | 'CASH_BAND' | 'RATIO_BAND'
  reason           text NOT NULL,           -- lisible : poids constatés vs bandes
  weights_before   jsonb NOT NULL,          -- {BTC: 0.47, ETH: 0.28, USDC: 0.25}
  weights_target   jsonb NOT NULL,
  legs             jsonb NOT NULL,          -- [{asset, side, amountUsdc}]
  risk_verdict     text NOT NULL,           -- 'ACCEPTED' | 'REJECTED:<code>'
  git_sha          text NOT NULL,
  created_at       timestamptz NOT NULL
);
CREATE UNIQUE INDEX ON decisions (run_date, strategy, is_shadow);

CREATE TABLE orders (
  client_order_id  text PRIMARY KEY,        -- déterministe, voir §7
  decision_id      uuid REFERENCES decisions(id),
  exchange_id      text,
  side             text NOT NULL,
  asset            text NOT NULL,
  requested_qty    numeric(20,8) NOT NULL,
  limit_price      numeric(20,8) NOT NULL,
  status           text NOT NULL,           -- 'PENDING'|'FILLED'|'PARTIAL'|'CANCELLED'|'REJECTED'
  filled_qty       numeric(20,8),
  filled_price     numeric(20,8),
  fees             numeric(20,8),
  created_at       timestamptz NOT NULL,
  settled_at       timestamptz
);

-- Snapshot quotidien pour le rapport et les courbes de benchmark
CREATE TABLE snapshots (
  run_date         date PRIMARY KEY,
  total_value_usdc numeric(20,8) NOT NULL,
  weights          jsonb NOT NULL,
  positions        jsonb NOT NULL,
  benchmarks       jsonb NOT NULL,          -- {hold_btc, hold_5050, ladder, dca}
  created_at       timestamptz NOT NULL
);

-- Traçabilité des apports et retraits, nécessaire au calcul de performance
CREATE TABLE cash_flows (
  id               uuid PRIMARY KEY,
  occurred_at      timestamptz NOT NULL,
  amount_usdc      numeric(20,8) NOT NULL,  -- positif = apport
  note             text
);
```

L'index unique sur `decisions` garantit l'idempotence : un second run le même jour ne peut pas produire une seconde décision.

Les `cash_flows` ne sont pas cosmétiques : sans eux, un apport se lit comme une performance et fausse tous les benchmarks. Le rendement doit être calculé en time-weighted return, pas en variation de valeur brute.

---

## 5. Stratégie de production : rééquilibrage à bandes

### 5.1 Allocation cible

| Ligne | Cible | Bande (écart relatif) | Fourchette absolue |
|---|---|---|---|
| BTC | 40 % | | |
| ETH | 30 % | | |
| USDC | 30 % | 10 % | 27 % – 33 % |

### 5.2 Deux déclencheurs distincts

BTC et ETH sont corrélés à environ 0,85. Ils montent et descendent ensemble, donc la bande qui travaille réellement est **crypto contre cash**. Le rééquilibrage entre BTC et ETH est un pari secondaire sur leur ratio, plus faible et plus bruyant. D'où deux déclencheurs séparés, avec des tolérances différentes.

**Déclencheur A : bande de cash (le principal)**

```
si poids(USDC) < 0.27 ou poids(USDC) > 0.33
  → rééquilibrage complet : toutes les lignes ramenées à la cible
```

C'est ici que vient l'essentiel de la valeur du système. Attendez-vous à ce que 80 % des déclenchements viennent de cette ligne.

**Déclencheur B : ratio BTC/ETH (secondaire)**

```
ratio = poids(BTC) / poids(ETH)          cible = 40/30 = 1.333
si ratio < 0.93 ou ratio > 1.73          (± 30 % relatif, bande volontairement large)
  → rééquilibrage BTC ↔ ETH uniquement, ligne cash inchangée
```

La bande est plus large que celle du cash précisément parce que ce pari est moins fondé.

### 5.3 Retour à la cible, pas au bord de bande

Quand un déclencheur s'active, on ramène les lignes **à la cible exacte**, pas au bord de la bande. Le retour au bord trade moins mais laisse dériver le portefeuille, et le gain en frais est négligeable ici (voir §5.5). Choix par défaut, modifiable en config via `rebalanceMode: "target" | "band_edge"`.

### 5.4 Apports d'argent frais

Un virement modifie les poids et peut déclencher un rééquilibrage immédiat, ce qui revient à investir la totalité de l'apport le jour même.

Comportement par défaut : **carence de 7 jours**. Un apport enregistré dans `cash_flows` gèle le déclencheur A pendant 7 jours, puis le système reprend son fonctionnement normal. Cela évite qu'un apport se transforme en achat massif au plus mauvais moment, sans pour autant laisser du cash dormir indéfiniment.

Alternative disponible en config (`newCashPolicy: "immediate" | "delay7d" | "manual"`).

### 5.5 Coût

Un rééquilibrage typique fait bouger environ 3 % de la valeur du portefeuille (le retour à la cible depuis un bord de la bande à ±10 %). À 0,25 % en maker (palier Intro Coinbase), cela coûte environ **0,01 % de la valeur totale** par événement. Avec 10 à 15 déclenchements par an (le rejeu 2024-01-01 → 2026-08-31 en donne 32 en 32 mois), le coût annuel du système reste de l'ordre de 0,1 %.

C'est un ordre de grandeur en dessous du ladder (0,55 % par aller-retour). La contrainte de conception n'est donc plus le coût mais la **fréquence de déclenchement** : des bandes trop serrées produiraient du bruit sans créer de valeur. La bande à ±10 % est le choix assumé de la fréquence, voir §5.7.

### 5.6 Stratégies shadow

Tournent en simulation sur les mêmes données, apparaissent dans le rapport quotidien, ne passent aucun ordre.

- **Ladder** : ancre unique, achat à -7 % (BTC) / -9 % (ETH), vente à +12 % / +15 %. Le concurrent direct, conservé pour arbitrer empiriquement.
- **DCA** : achat d'un montant fixe à date fixe. Benchmark de simplicité. Si le rééquilibrage ne bat pas le DCA sur 12 mois, il ne se justifie pas.
- **Hold** : BTC seul et 50/50 BTC/ETH, calculés en `benchmark.ts`.

### 5.7 Décision du 2026-11-12 : bande à ±10 % et jambe minimale à 100 USDC

Decision: la bande cash relative de `rebalance` passe de ±20 % à **±10 %** (USDC déclenche hors de [27 %, 33 %] au lieu de [24 %, 36 %]), et la jambe minimale `MIN_LEG_USDC` de la couche risque passe de 200 à **100 USDC**. — Reason: l'opérateur veut des rééquilibrages plus fréquents sur des montants plus petits (« j'ai envie que ça bouge plus »), décidé le 2026-11-12.

Mesure à l'appui (rejeu local, non versionné, 2024-01-01 → 2026-08-31, frais maker de 0,25 %, palier Intro Coinbase constaté par l'opérateur) :

| Configuration | Déclenchements | Frais | Valeur finale | TWR |
|---|---|---|---|---|
| ±20 % / 200 USDC (avant) | 12 | 34 USDC | 23 333 | 44,30 % |
| ±10 % / 100 USDC (après) | 32 | 53 USDC | 23 241 | 44,41 % |

Pas de gagnant net : la fréquence est le choix assumé. Les deux valeurs vont ensemble : avec ±10 % mais un plancher resté à 200, 16 des 52 déclenchements n'exécutaient aucune jambe. Aucun autre seuil de la couche risque ne change (`COOLDOWN`, `MIN_CASH`, `REBALANCE_TOO_LARGE`…).

### 5.8 Décision du 2026-11-12 : plafond d'ampleur d'un run relevé à 25 %

Decision: le plafond d'ampleur d'un run `REBALANCE_TOO_LARGE_PCT` (`src/core/risk.ts`) passe de **11 %** à **25 %**, et le refus du run entier sans rabotage (O2) est conservé. — Reason: aux montants réels de l'opérateur (6 200 USDC, +110 USDC/mois), un rejeu local montre que le plafond à 11 % peut figer le portefeuille indéfiniment. Quand la bande est enfin franchie après une longue dérive BTC/ETH, le retour à la cible dépasse 11 % ; le run est refusé en bloc, et l'écart ne redescend jamais sous le plafond. À ±20 %, 205 runs étaient refusés dès 2025-04-08. Le rejeu versionné montre le même blocage sur le déclencheur B de `rebalance_ab` : 4 RATIO_BAND les 2025-08-22, 23, 24 et 26, pour environ 13 % (12,9 à 13,8 %). Décidé le 2026-11-12 par l'opérateur, qui l'a préféré au rabotage à 11 % et à une simple alerte.

Effet sur le rejeu versionné : seule la ligne `rebalance_ab` bouge (valeur finale 23 296,17 → 23 510,21 USDC, TWR 44,94 % → 46,69 %, 36 → 33 déclenchements) ; `rebalance` et les quatre références sont inchangées. Valeurs de non-régression, pas un verdict de rentabilité. Aucun autre seuil ne change (`MIN_LEG_USDC`, `COOLDOWN_DAYS`, `MIN_CASH_PCT`, `MAX_EXPOSURE_PCT`…). Le garde-fou reste un garde-fou contre un bug de dimensionnement : à 25 %, 1 550 USDC par run au plus sur 6 200 USDC.

### 5.9 Décision du 2026-11-13 : au-delà de 2 % d'écart à la clôture, la décision se recalcule sur le mid ; au-delà de 20 %, elle est refusée

Decision: quand le mid en direct s'écarte de plus de 2 % de la clôture sur un actif, la décision de production est recalculée sur les deux mids ; au-delà de 20 % (`LIVE_DRIFT_MAX_PCT`, inclusif), ou si un mid manque, ou si la clôture est invalide, elle est refusée en `PRICE_SANITY` comme avant. Les seuils d'exposition, de cash et d'ampleur se rappliquent sur la valeur au mid. — Reason: le 2026-11-13, `CASH_BAND` (USDC à 35,76 % > 33 %) a proposé deux achats, rejetés tous deux en `PRICE_SANITY` : la clôture du 2026-11-12 (BTC 71 369,9 ; ETH 2 017,36) était à −4,6 % et −5,3 % du mid vers 06:00 UTC (BTC ≈ 68 066 ; ETH ≈ 1 909,8). Un mouvement de marché ordinaire faisait perdre la journée. Décidé le 2026-11-13 par l'opérateur. Détail et critères : `docs/specs/ubac-prix-au-carnet.md` (K6, D7, critères 24 à 29).

Livré en deux lots. Le premier met la borne à 20 % et le prix de décision dans la couche risque, sans changer le comportement du job quotidien ; le second recalcule la décision dans `daily.ts`. Les ombres et le rejeu ne recalculent jamais : leurs verdicts ne bougent pas. Le second essai post-only (D4 de la spec prix-au-carnet, pas encore sur `main`) devra revalider avec les mêmes `prices` et `closes`.

---

## 6. Couche risque

Déterministe, testée exhaustivement, appliquée à toute intention quelle que soit son origine.

| Règle | Valeur | Code de rejet |
|---|---|---|
| Whitelist d'actifs | BTC, ETH, USDC uniquement | `ASSET_NOT_ALLOWED` |
| Devise de cotation | USDC exclusivement, jamais EUR | `QUOTE_NOT_ALLOWED` |
| Exposition max par actif | 50 % de la valeur totale | `MAX_EXPOSURE` |
| Réserve USDC minimale | 15 % après rééquilibrage | `MIN_CASH` |
| Ampleur max d'un rééquilibrage | 25 % de la valeur totale en un run (valeur de la phase 0, rétablie le 2026-11-12, §5.8) | `REBALANCE_TOO_LARGE` |
| Jambe minimale | 100 USDC, sinon la jambe est ignorée | `LEG_TOO_SMALL` |
| Fréquence minimale | 7 jours entre deux rééquilibrages complets | `COOLDOWN` |
| Écart au prix marché | rejet si limite > 2 % du mid | `PRICE_SANITY` |
| Écart mid / clôture | recalcul de la décision au-delà de 2 %, rejet au-delà de 20 % (§5.9) | `PRICE_SANITY` |
| Cohérence de solde | rejet si divergence > 1 % entre exchange et état interne | `RECONCILIATION_DRIFT` |

### Les deux règles qui comptent vraiment

**`REBALANCE_TOO_LARGE`** est le garde-fou central de cette stratégie. Un bug de calcul de poids, un prix aberrant renvoyé par l'API, un solde mal lu : tous se manifestent par un rééquilibrage démesuré. Plafonner l'ampleur à 25 % de la valeur totale transforme un bug catastrophique en anomalie visible et récupérable.

**`COOLDOWN`** empêche l'oscillation. Sans lui, un portefeuille posé juste au bord d'une bande pourrait déclencher plusieurs jours d'affilée sur du bruit de marché.

### Pas de stop-loss

Un stop-loss est incompatible avec un système qui rééquilibre vers la cible, donc qui achète mécaniquement les baisses. Il transformerait chaque repli en perte réalisée au pire moment.

Le contrôle du risque repose sur l'**allocation cible elle-même** : la ligne USDC est le coussin, et un plafond d'exposition à 50 % par actif borne le pire cas. Un drawdown de 25 % (borne incluse) déclenche une **alerte** — au franchissement puis à chaque palier de 10 points plus profond, pas tous les jours (§6.2) —, ni une vente ni une suspension des rééquilibrages (§6.1). La décision de sortir reste humaine.

### 6.1 Décision du 2026-11-21 : le drawdown de 25 % n'est plus qu'une alerte

Decision: le drawdown de −25 % ou pire (borne incluse) ne suspend plus les rééquilibrages de la stratégie de production : `decide()` est appelé et sa décision validée comme n'importe quel jour. Il déclenche une **alerte seule** (ntfy `DRAWDOWN`, encadré « ALERTE — » du rapport, ligne du journal du run). Les autres garde-fous sont inchangés (plafond d'exposition à 50 % par actif, `REBALANCE_TOO_LARGE`, `MIN_CASH`, `COOLDOWN`, etc.), et aucune vente n'est déclenchée par le drawdown lui-même. — Reason: « un plongeon est une opportunité, c'est maintenant qu'il faut continuer à acheter » ; un run réel venait de s'arrêter sur `SUSPENSION_DRAWDOWN : drawdown a -26.17 %`. Décidé le 2026-11-21 par l'opérateur. Un drawdown indisponible (premier run, historique trop court) n'alerte pas, comme avant.

### 6.2 Décision du 2026-12-01 : l'alerte de drawdown part au franchissement et à chaque palier, pas tous les jours

Decision: l'alerte du §6.1 ne part plus chaque jour passé sous −25 %. Elle part **le jour où le recul passe à −25 % ou plus bas** (franchissement, borne incluse), puis **à chaque palier plus profond de 10 points** : −35 %, −45 %, −55 %… Les paliers vont jusqu'à −95 % : le recul ne descend pas sous −100 %, et la grille s'arrête avec lui (`DRAWDOWN_FLOOR`). L'alerte se **réarme** quand le recul remonte au-dessus de −25 %, sans marge. — Reason: le portefeuille restait sous −25 % pendant plusieurs jours et chaque run répétait la même alerte (push, 🚨, encadré) : l'opérateur n'apprenait rien de ces répétitions, et le 🚨 permanent masquait les vraies urgences. Décidé les 2026-11-30 et 2026-12-01 par l'opérateur.

Le §6.1 est inchangé sur le fond : l'alerte reste une alerte seule, la production décide et les garde-fous jouent comme avant (D6).

- **D1, palier signalé pendant l'épisode.** L'épisode court du franchissement de −25 % jusqu'à la remontée au-dessus de −25 %. Un palier déjà signalé ne l'est plus dans l'épisode, même après un rebond : −36 % → −30 % → −36 % ne donne pas de nouvelle alerte.
- **D2, bornes incluses.** Chaque palier pile déclenche l'alerte. La comparaison porte sur la valeur exacte, pas sur l'arrondi : −24,996 %, affiché « -25.00 % », n'alerte pas.
- **D3, saut de plusieurs paliers.** Un seul push, au palier le plus profond franchi, avec le recul réel. De −20 % à −47 %, l'alerte nomme le palier −45 % et le palier suivant est −55 %.
- **D4, état porté d'un jour à l'autre.** Le palier signalé est écrit avec la photo du jour. Un second run le même jour relit la même décision, sans faire avancer l'état ni renvoyer le push. Si un run échoue avant sa photo, le suivant re-signale : un push doublé vaut mieux qu'une alerte perdue. Un état absent ou illisible vaut « rien signalé » : le jour du déploiement, une dernière alerte part si le recul est à −25 % ou plus bas.
- **D5, recul indisponible.** Ni alerte, ni réarmement, ni mention : l'état est conservé.
- **D6, trading inchangé.** La décision de production est la même un jour d'alerte et un jour silencieux.

Un jour sans alerte n'a ni push, ni 🚨, ni « ALERTE DRAWDOWN » dans l'objet, ni encadré, ni ligne `ALERTE_DRAWDOWN` dans le journal du run ; l'emoji de l'objet suit la table de `docs/rapport-quotidien.md` sans sa ligne 1. Sous −25 % et déjà signalé, le corps porte une **mention discrète** d'une ligne, sans encadré. Si l'envoi du push échoue après l'écriture de la photo, il n'est pas renvoyé : le mail porte alors le 🚨.

---

## 7. Exécution Coinbase

- Portefeuille Coinbase **dédié**, clé API scopée dessus uniquement. Le portefeuille principal doit être invisible pour l'agent. Protection structurelle, pas logicielle.
- Permissions : lecture + trade. **Jamais de permission de retrait.**
- Ordres **limit post-only** exclusivement. Un ordre qui s'exécuterait en taker est rejeté par l'exchange plutôt qu'exécuté au prix fort. Cela préserve le statut maker (0,25 % contre 0,6 %).
- Prix limite : meilleur acheteur à l'achat, meilleur vendeur à la vente, lus au carnet juste avant la couche risque, qui valide ce prix. Voir [ubac-prix-au-carnet.md](ubac-prix-au-carnet.md) (D2, D3), qui remplace « mid ± 0,1 % ».
- `client_order_id` déterministe : `sha256(run_date | asset | side | leg_index)` tronqué. Un rejeu du job ne peut pas doubler l'ordre.
- Paires **exclusivement en USDC** (voir §11).

### Rééquilibrage partiellement exécuté

Cas propre à cette stratégie : un rééquilibrage comporte plusieurs jambes, et une jambe peut ne pas s'exécuter (post-only rejeté, marché qui bouge). Le portefeuille se retrouve dans un état intermédiaire.

Ce n'est **pas une erreur** et il ne faut surtout pas compenser dans la foulée. Le run suivant relira les poids réels et recalculera. La stratégie est sans mémoire, donc naturellement auto-correctrice. Il faut simplement que le cooldown de 7 jours n'empêche pas cette correction : le cooldown s'applique aux rééquilibrages **complets réussis**, pas à un run qui suit une exécution partielle.

### Réconciliation

Chaque run commence par la réconciliation, avant toute décision :

1. Lire les soldes réels et les ordres ouverts sur Coinbase.
2. Mettre à jour les `orders` en `PENDING` selon leur statut réel.
3. Annuler tout ordre limit non exécuté posé par un run antérieur, quel que soit son âge ([ubac-prix-au-carnet.md](ubac-prix-au-carnet.md), D5).
4. Comparer soldes réels et état interne. Divergence > 1 % : abandon du run et alerte.

L'état de l'exchange fait toujours foi. L'état interne n'est qu'un cache.

---

## 8. Job quotidien

Cron Scaleway : `0 7 * * *` en **`Europe/Paris`** (décidé le 2026-09-27 ; ce paragraphe disait UTC). Le run tombe donc à 05:00 UTC l'été et à 06:00 UTC l'hiver : le changement d'heure le déplace, mais toujours après la clôture des bougies daily crypto à 00:00 UTC, donc sans effet sur les prix lus.

```
1. Healthcheck de démarrage, log du git_sha
2. Réconciliation (§7) → abandon si divergence
3. Lecture des soldes réels + prix (OHLCV 200j)
4. Calcul des poids, détection des cash_flows récents
5. Pour chaque stratégie :
     decide() → Intent[]
     risk.validate() → verdict
     persistance dans `decisions` (y compris trigger NONE)
6. Exécution des jambes de la stratégie active uniquement
7. Calcul des benchmarks (time-weighted) et snapshot
8. Envoi du rapport Brevo
9. Ping du healthcheck externe
```

Timeout 5 min. **Max retries = 0** : un retry automatique après timeout partiel pourrait doubler une jambe. Le `client_order_id` protège, mais on ne dépend pas d'une seule ligne de défense.

---

## 9. Notifications

### Rapport quotidien (Brevo, après chaque run)

- Valeur totale, P&L jour et cumulé en **time-weighted return** (neutralise les apports).
- **Poids actuels vs cibles vs bandes**, avec la distance au prochain déclenchement. C'est l'information la plus utile du rapport : elle dit quand quelque chose va se passer.
- Décision du jour, y compris quand le trigger est `NONE`.
- Comparaison au hold BTC, au hold 50/50, au ladder shadow et au DCA shadow.
- Sharpe glissant 90 jours et max drawdown.

Domaine authentifié (SPF, DKIM) sur `olalpinesolutions`, sinon les rapports finissent en spam. Tag `daily-report` sur chaque envoi. HTML inline minimal, lisible sur téléphone.

### Alertes (ntfy, push immédiat)

Rééquilibrage exécuté, drawdown ≥ 25 % (borne incluse, alerte seule, §6.1), au franchissement puis à chaque palier de 10 points plus profond, une seule fois par palier dans l'épisode (§6.2), `REBALANCE_TOO_LARGE` déclenché, divergence de réconciliation, jambe rejetée, job en échec.

Le mail est un mauvais canal d'alerte : un drawdown le dimanche ne doit pas attendre le lundi.

### Surveillance de l'absence

L'absence de rapport n'alerte de rien par elle-même. Healthcheck externe (Healthchecks.io) pingé en fin de run, qui alerte si le ping manque. La surveillance ne doit pas dépendre du système surveillé.

---

## 10. Infrastructure et déploiement

### Neon

Projet en **AWS eu-central-1 (Francfort)**, sinon région US par défaut. Chaîne de connexion pooled. L'auto-suspend réveille la base au premier connect, quelques centaines de ms, sans importance ici.

### Scaleway Serverless Jobs

1. Container Registry privé, namespace `fr-par`.
2. Build **explicitement `linux/amd64`** (sinon crash silencieux depuis un Mac ARM).
3. Job : 256 Mo RAM, 0,1 vCPU.
4. Secrets en **variables secrètes** : `DATABASE_URL`, `COINBASE_API_KEY`, `COINBASE_API_SECRET`, `BREVO_API_KEY`, `NTFY_TOKEN`, `HEALTHCHECK_URL`.
5. Timeout 5 min, max retries 0, cron trigger.

### GitHub Actions

```yaml
jobs:
  test:      # bloquant, couche risque incluse
  build:     # needs: test
  deploy:    # needs: build, environment protégé
```

- Login registry : username `nologin`, password = secret key Scaleway.
- **Tag par SHA de commit, jamais `latest`.** Le SHA est persisté dans `decisions` : on doit pouvoir dire quelle image tournait le jour d'une décision douteuse.
- Application IAM dédiée, policy limitée à `ContainerRegistryFullAccess` et `ServerlessJobsFullAccess`.
- `workflow_dispatch` avec flag `DRY_RUN=true` : même image, adapter Coinbase remplacé par un mock qui log. Permet de valider une modification de bandes sur les données réelles du jour sans engager quoi que ce soit.

---

## 11. Fiscalité

Contrainte qui a un impact direct sur le code :

- En France, une cession crypto vers EUR est un **fait générateur d'imposition**, un échange crypto vers crypto ne l'est pas. La jambe cash doit donc être **USDC et jamais EUR**. La couche risque rejette toute paire `*-EUR` (`QUOTE_NOT_ALLOWED`).
- L'historique 2024-2025 contient des ventes SOL-EUR et ETH-EUR. L'agent ne doit reproduire ce schéma sous aucune condition.
- Avantage du rééquilibrage à bandes sur le ladder : **de l'ordre de 10 à 15 événements par an (bande à ±10 %, §5.7) contre 15 à 25**. Moins de cessions à tracer (l'écart se réduit depuis le 2026-11-12), et un profil d'activité bien moins susceptible d'être requalifié en BIC professionnels, ce qui n'est pas neutre avec une SASU à côté.
- Prévoir un export CSV des cessions (`orders` avec fills et frais) pour la déclaration. Penser au formulaire 3916-bis pour les comptes d'actifs numériques à l'étranger.

Ces points sont des contraintes techniques constatées, pas un conseil fiscal. À cadrer avec le comptable avant passage en réel.

---

## 12. Tests

- **Couche risque : couverture 100 %, non négociable.** Chaque code de rejet a son test.
- **Calcul de poids** : property test, la somme des poids vaut toujours 1 aux arrondis près.
- **Symétrie du rééquilibrage** : après application des jambes calculées, les poids résultants doivent égaler la cible. C'est le test central de `rebalance.ts`.
- **Exécution partielle** : simuler une jambe non exécutée et vérifier que le run suivant recalcule correctement sans compenser deux fois.
- **Idempotence** : deux runs consécutifs le même jour ne produisent qu'une décision et qu'un jeu d'ordres.
- **Apports** : vérifier que la carence de 7 jours gèle bien le déclencheur A et que le time-weighted return ne compte pas l'apport comme une performance.
- **Rejeu de l'historique réel** : les prix BTC/ETH de 2024-2026 servent de jeu de données pour comparer bandes, ladder et DCA sur la même période.
- **Attention au biais de backtest** : un backtest sur données antérieures à la conception valide l'implémentation, pas la stratégie. Seul le forward testing compte.

---

## 13. Phases

| Phase | Contenu | Durée | Sortie |
|---|---|---|---|
| 0 | `core` + tests + comparaison des 3 stratégies sur l'historique | 1 soirée | paramètres de bandes validés |
| 1 | Adapters, DB, job, rapport Brevo. Mode observation, **aucune exécution** | 1 soirée | rapport quotidien reçu, 3 stratégies en shadow |
| 2 | Infra Scaleway + Neon + CI/CD | 1 soirée | job en production, toujours sans exécution |
| 3 | Activation de l'exécution | 1 mois | premiers rééquilibrages réels |
| 4 | Ajustement des bandes selon les données observées | | |

Ne pas raccourcir la phase 1. Un mois de rapports quotidiens sans exécution coûte zéro euro et révèle la quasi-totalité des bugs de logique.

Point spécifique à cette stratégie : avec une dizaine de déclenchements par an (bande à ±10 %, §5.7), la phase 1 d'un mois pourrait ne montrer **aucun** rééquilibrage. C'est normal. La validation en phase 1 porte sur la justesse des poids affichés et sur la distance annoncée au prochain déclenchement, pas sur l'observation d'un événement.

---

## 14. Sortie propre

Commande `jobs/liquidate.ts`, déclenchable en CLI et depuis un bouton d'action ntfy :

1. Annulation de tous les ordres ouverts.
2. Liquidation des positions vers USDC en limit post-only.
3. Désactivation du cron trigger.
4. Rapport final avec le récapitulatif des cessions.

À écrire dès la phase 1. Le jour où on veut arrêter, on n'improvise pas un script à la main.

---

## Annexe : paramètres par défaut

```jsonc
{
  "strategy": "rebalance",
  "shadowStrategies": ["ladder", "dca"],

  "rebalance": {
    "targets": { "BTC": 0.40, "ETH": 0.30, "USDC": 0.30 },
    "cashBandRelative": 0.10,        // USDC déclenche hors de 27 % – 33 %
    "ratioBandRelative": 0.30,       // BTC/ETH déclenche hors de 0.93 – 1.73
    "rebalanceMode": "target",       // "target" | "band_edge"
    "newCashPolicy": "delay7d"       // "immediate" | "delay7d" | "manual"
  },

  "ladder": {                        // shadow uniquement
    "BTC": { "buyStep": 0.07, "sellStep": 0.12, "trancheUsdc": 500 },
    "ETH": { "buyStep": 0.09, "sellStep": 0.15, "trancheUsdc": 500 }
  },

  "risk": {
    "maxExposurePerAsset": 0.50,
    "minCashPct": 0.15,
    "maxRebalanceMagnitudePct": 0.25,
    "minLegUsdc": 100,
    "cooldownDays": 7,
    "priceSanityPct": 0.02,
    "maxLiveDriftPct": 0.20,
    "reconciliationDriftPct": 0.01,
    "drawdownAlertPct": 0.25
  },

  "execution": { "postOnly": true, "quoteCurrency": "USDC", "limitOffsetPct": 0.001 },
  "schedule": { "cron": "0 7 * * *", "timezone": "Europe/Paris" }
}
```

Coût de référence : environ 0,01 % de la valeur du portefeuille par rééquilibrage, soit de l'ordre de 0,1 % par an à 10-15 déclenchements.
