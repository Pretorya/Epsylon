# Déployer une application Next.js sur Dokploy

[English](deploy-dokploy.md) · Français

Ce guide couvre ce qui est propre à Dokploy. Les commandes, `--env-file`,
`--wait`, `--json` et `check --strict` fonctionnent comme dans le
[guide Coolify](deploy.fr.md). Il ne certifie pas la conformité au RGPD :
`check` signale seulement des manques techniques.

## Ce qui est pris en charge

Epsylon 0.9.0 déploie en local sur Dokploy auto-hébergé ou sur
un serveur existant géré par Dokploy auto-hébergé ou Dokploy Cloud.
Les [essais de la 0.9](dogfood/0.9-runbook.md) couvrent Dokploy v0.31.12
en local et via SSH, ainsi que Cloud v0.32.1. Les restaurations S3 ont été
vérifiées sur les deux serveurs distants. La
[répétition de la 0.7](dogfood/0.7-runbook.md) décrit les essais précédents
sur Cloud v0.32.0. Les [essais sur Cloud v0.32.1](dogfood/0.8-runbook.md#cloud-timer-observations)
détaillent la pause et la modification de l’horaire en deux opérations
distinctes. Pour une application locale existante,
[conservez les identifiants](release/upgrade-0.9.fr.md)
et omettez `serverId`. Modifier ce champ ne déplace pas vos données.

Les stacks Swarm ne sont pas prises en charge. Epsylon ne déplace pas une
application de Coolify vers Dokploy.

## Ordre

Installez [Epsylon 0.9.0](release/0.9.0.md) avec Node.js 24 ou plus.
Pour un projet existant, remplacez l’initialisation par un aperçu
`epsylon init --update --dry-run` puis une mise à jour après vérification.
Les [tests locaux](deploy.fr.md#image-locale) utilisent des valeurs de
test. Le proxy facultatif de build reste local et `--smoke` ne teste
ni le serveur Dokploy ni les sauvegardes.

```bash
npm install -g epsylon@0.9.0
epsylon doctor
epsylon fix
epsylon init --target dokploy
# À distance, renseigner target.dokploy.serverId dans epsylon.yaml
epsylon plan
epsylon check
# Facultatif avec Docker local et des valeurs de test
epsylon build --smoke
# Vérifiez, commitez et poussez les fichiers générés avant le déploiement.
epsylon deploy --dry-run
epsylon deploy --wait
```

`init --target dokploy` écrit un bloc `target.dokploy` dans `epsylon.yaml`.
`deploy` y enregistre les identifiants de ce qu'il crée, entre guillemets :
gardez-les, car YAML lit un identifiant comme `12e5` comme un nombre.
`init --force` garde l'hébergeur du fichier qu'il remplace, sauf si vous passez
`--target`.

```yaml
target:
  dokploy:
    apiUrl: null        # ou DOKPLOY_URL
    serverId: null      # facultatif, déploiement local
    composeId: null     # l'application, enregistrée par deploy
    postgresId: null    # la base, enregistrée par deploy
```

Le fichier Compose généré est propre à un hébergeur : Dokploy résout
`build.context` depuis `.epsylon/`, Coolify depuis la racine du dépôt. Après un
changement d'hébergeur, relancez `epsylon plan` et commitez.

Avant le déploiement, [construisez l’image en local](deploy.fr.md#image-locale) avec `epsylon build`. Ajoutez `--smoke` pour tester le démarrage avec une base PostgreSQL vide et temporaire.

## Prévisualiser un déploiement

Après `epsylon plan`, lancez `epsylon deploy --dry-run` ou
`epsylon deploy --dry-run --env-file .env.production --json`. Fournissez
les paramètres habituels, dont `DOKPLOY_URL` et `DOKPLOY_API_KEY`.
Epsylon authentifie les lectures nécessaires des réglages de l’instance,
du serveur choisi, des projets, des applications Compose enregistrées,
de leurs environnements, des domaines, de Postgres, des sauvegardes et des
tâches. Une entrée invalide, un refus d’authentification ou un placement
invérifiable arrête la simulation avec le code 1.

`--cwd` et `--take-over-domain` gardent leur effet habituel.
`--create-database` concerne uniquement Coolify. `--wait` et `--timeout`
sont incompatibles avec `--dry-run`. La simulation ne modifie aucun fichier,
n’envoie aucune valeur applicative, ne lance ni build ni migration et ne
sonde pas le site.

Extraits d’une mise à jour dans le terminal, puis dans `data.changes`.
La sortie JSON contient `data.dryRun: true` et `data.serverId` (`null` pour
un placement local).

```text
Dry run — Dokploy, server local, environment env-1
  unchanged database: Postgres pg-1
  update application: shop (web-1) and deploy
  update environment: Application variables [API_SECRET]
  unchanged domain: https://shop.example.com
  create cron: /sync (0 1 * * *)
```

`delete` indique une tâche gérée devenue inutile ou un doublon de planification.
`unknown` peut signaler une liste de sauvegardes absente, une destination S3
non vérifiée ou des migrations SQL en attente. Epsylon ne demande jamais les
identifiants de la destination. La simulation ne garantit ni les droits
d’écriture ni le succès du build. Consultez `data.warnings` avant le déploiement.

### Diagnostiquer un échec

`epsylon deploy --wait` suit le déploiement web. Même sans `--wait`, Epsylon
suit les migrations. Après un échec, il demande les 100 dernières lignes
du journal du déploiement concerné avec `deployment.readLogs`. Il affiche
uniquement des conseils prédéfinis, y compris dans `errors[].message`
(`DEPLOY_FAILED`, code de sortie 1).

Par exemple, `EADDRINUSE` indique un problème de démarrage. Vérifiez la
commande de démarrage et le processus qui occupe le port 3000. Pour l’erreur
Prisma `P3018`, vérifiez le SQL en échec et l’historique des migrations avant
de réessayer. Si les journaux sont inaccessibles ou ambigus, retrouvez
l’identifiant indiqué dans **Deployments** sur l’application Compose web ou
de migration. Le [guide Coolify](deploy.fr.md#diagnostiquer-un-échec) couvre
aussi le fichier de verrouillage, Prisma Client et les variables manquantes.

### Vérifier la santé de l’application

```sh
epsylon deploy --wait --probe --probe-path /api/health/readiness --expect-status 200,204
```

La sonde utilise le nouvel identifiant Compose web et le serveur réel
de l’application, y compris sur Dokploy Cloud. Elle intervient après un
déploiement réussi et utilise le temps d’attente restant. Un échec du
déploiement renvoie `DEPLOY_FAILED`. Un échec de la sonde renvoie
`PROBE_FAILED` et conserve les identifiants et l’état terminé. Les deux
entraînent une sortie 1. Consultez `data.health` pour le DNS et TLS, puis
`data.diagnostic` pour l’étape, les indices et la prochaine vérification.

Après un code 5xx, la lecture facultative `deployment.readLogs` cible cet
identifiant de déploiement. Ce journal peut ne couvrir que le build.
Consultez le conteneur actif pour les erreurs à l’exécution, notamment
Prisma `P1001` et les variables absentes. Un accès restreint conserve
l’erreur initiale. Voir les [contrôles après déploiement](deploy.fr.md#vérifier-lapplication-après-le-déploiement)
pour les limites, le diagnostic et la vérification sans redéploiement.

## Choix du serveur

Omettez `serverId` ou laissez-le à `null` pour déployer en local si l’instance
le permet. Les manifestes locaux existants restent valides. Dokploy Cloud et
les instances où `remoteServersOnly` est activé exigent un identifiant explicite,
même si un seul serveur est visible. Copiez l’identifiant d’un serveur de
déploiement existant dans Dokploy et placez-le entre guillemets dans
`epsylon.yaml`. Cet exemple sélectionne un serveur distant.

```yaml
target:
  dokploy:
    apiUrl: null
    serverId: "srv_eu_1"
    composeId: null
```

`init --update` conserve ce choix. `DOKPLOY_ENVIRONMENT_ID` sélectionne
séparément l’environnement du projet. Aucune option, variable d’environnement
ou position dans la liste des serveurs ne remplace `serverId`.

Avant toute écriture, `deploy` vérifie le mode de l’instance et interroge
`server.one`. Le serveur doit avoir l’identifiant demandé, le type `deploy`
et le statut `active`. En cas d’erreur `DEPLOY_PREREQUISITE`, vérifiez les
points suivants.

- Si le mode est inconnu, vérifiez l’URL, la version de l’API et les droits
  de lecture des paramètres.
- Pour une erreur 404, vérifiez l’identifiant et la visibilité du serveur
  avec cette clé. Pour une erreur 401 ou 403, vérifiez le droit indiqué et
  l’appartenance à l’organisation. Si l’authentification échoue, vérifiez
  `DOKPLOY_URL` et `DOKPLOY_API_KEY`.
- Pour une erreur 429, attendez avant de réessayer.

### Placement et reprise

L’application web, Postgres et le service de migration doivent partager le
même environnement Dokploy, le même serveur et le réseau privé `dokploy-network`.
La clé doit permettre de lire le projet et les ressources enregistrées, et de
créer ou mettre à jour les services. En local, les requêtes de création omettent
`serverId`. À distance, les trois requêtes envoient le même identifiant explicite.
Préparez le serveur et configurez l’accès SSH dans Dokploy avant de déployer.
Epsylon ne crée pas de serveur et ne demande pas sa clé SSH privée.

À chaque tentative, y compris après une création partielle, `deploy` vérifie
`composeId`, `postgresId` et `migrationId` avant la première écriture. Conservez
ces identifiants dans `epsylon.yaml`. Chaque nouvel identifiant est enregistré
avant de poursuivre la configuration. L’application web attend la réussite de
la migration. En cas d’échec, consultez le déploiement du service de migration,
corrigez la cause et relancez `epsylon deploy --wait`.

Si une ressource manque ou si son placement diffère ou reste invérifiable,
contrôlez l’identifiant indiqué dans le projet Dokploy, rétablissez les accès
et vérifiez `DOKPLOY_ENVIRONMENT_ID` et `target.dokploy.serverId`. Rétablissez
la sélection d’origine avant de réessayer. Effacer les identifiants peut créer
des doublons ou une base vide. Un changement de serveur exige une migration
des données distincte. Epsylon ne déplace aucune ressource et ne bascule
jamais automatiquement en local.

## Avant le premier déploiement

Dans Dokploy :

1. Créez un projet. `deploy` utilise son environnement par défaut.
2. Créez une clé d'API (Profile, API/CLI Keys).
3. Pour un dépôt privé, créez une paire de clés qui lui est réservée, ajoutez la
   clé publique au dépôt comme **clé de déploiement en lecture seule**, et la
   paire dans Dokploy (SSH Keys).

Dans le dépôt, ajoutez `.epsylon/.env` au fichier `.dockerignore`. Dokploy écrit
les variables dans ce fichier, dans son clone, avant le build, et `COPY . .` le
prendrait dans les couches de build. L'image finale ne le contient pas.

## Migrations et secrets de build

Avant le déploiement, vérifiez les [commandes d’installation et de build](deploy.fr.md#commandes-dinstallation-et-de-build).
Consultez les commandes Vercel signalées dans `.epsylon/MIGRATION.md`
et contrôlez le lockfile retenu à la racine du dépôt.

Les mêmes contrôles de génération Prisma et de migration s’appliquent
sur Dokploy. Vérifiez `stack.prismaGenerators` après `init --update` et
traitez les risques signalés dans `data.migrationRisks` avant le build.
Un script de migration doit échouer si les identifiants manquent.

Avec Postgres géré, vérifiez `database.migrations` après `init` ou
`init --update`. Choisissez `prisma`, `drizzle`, une commande comme
`["node", "scripts/migrate.mjs"]` ou `null` pour désactiver les migrations.
Retirez les migrations des scripts d’installation et de build. Conservez
`prisma generate` et `next build`. Désactivez les déclencheurs Git existants
avant de pousser le code. Lancez `plan` et poussez l’historique des migrations,
la configuration de l’outil, le fichier de verrouillage et les fichiers générés.

À chaque `deploy`, dès le premier, Dokploy lance
`.epsylon/docker-compose.migrate.yml` dans un projet Compose dédié sur
`dokploy-network`, sans domaine. Conservez `target.dokploy.migrationId`.
Epsylon désactive le déploiement Git automatique des deux applications en
configurant les migrations. Gardez la branche stable et déployez une seule
révision à la fois. Même sans `--wait`, un échec bloque le déploiement web.
Consultez le projet de migration dans Dokploy avant de réessayer. Prévoyez
des changements compatibles avec la version en service. Epsylon n’annule
pas les modifications SQL.

Pour « Copy the data », le dump contient déjà le schéma. Avec
`database.migrations: null`, lancez `plan`, poussez les fichiers et déployez
pour créer une base vide. Restaurez le dump et l’historique des migrations
avant de réactiver les migrations et de répéter le déploiement. Gardez le
trafic sur l’ancien site jusqu’à la fin des vérifications.

En 0.9, vérifiez les [scripts de migration](deploy.fr.md#migrations-du-schéma)
avant le déploiement. Après `init`, examinez les accès au build avec
`epsylon fix --build-inputs` et prévisualisez chaque modification avec
`epsylon fix --build-input NAME`.

Si `next build` a besoin d’une variable serveur, ajoutez `build: true` à son
entrée sous `environment.variables`. Fournissez sa valeur à chaque déploiement
via le shell ou `--env-file`. Compose lit le fichier `.epsylon/.env` de
Dokploy et BuildKit monte le secret pendant le script de build. Utilisez
une version récente de Docker qui accepte les secrets en variables
d’environnement et `COPY --exclude`. Gardez les valeurs hors des journaux et
des pages générées. Voir [l’exemple](deploy.fr.md#variables-serveur-pendant-le-build).

Vérifiez la source et le niveau de confiance indiqués par `init` et `plan`
(`data.buildInputs` en JSON). Le besoin peut être conditionnel. Gardez
les URL de base de données privées. Si le prérendu interroge Postgres,
le builder doit aussi avoir accès au réseau de la base. Privilégiez une
requête au moment du traitement de la demande HTTP.

## Environnement

À définir dans l'environnement du processus. Aucune n'est écrite dans
`epsylon.yaml` ni dans `.epsylon/`.

| Variable | Obligatoire | Rôle |
| --- | --- | --- |
| `DOKPLOY_API_KEY` | oui | Clé d'API. Jamais copiée sur l'application. |
| `DOKPLOY_URL` | si `target.dokploy.apiUrl` vaut `null` | Origine de Dokploy, par exemple `https://dokploy.example.com`. Utilisez `https://` : `deploy` avertit pour une URL `http://` vers une autre machine, car la clé et les secrets circuleraient en clair. |
| `DOKPLOY_DOMAIN` | oui | Nom d'hôte public, sans chemin ni port. |
| `EPSYLON_GIT_REPOSITORY` | oui | URL git que Dokploy clone. Avec une clé SSH, la forme SSH (une URL HTTPS github.com est convertie). |
| `EPSYLON_GIT_BRANCH` | oui | Branche qui contient déjà `.epsylon/`. |
| `DOKPLOY_ENVIRONMENT_ID` | si la clé voit plusieurs projets | Où créer l'application. Il figure dans l'adresse de la page de l'environnement, après `/environment/`. |
| `DOKPLOY_SSH_KEY_ID` | pour un dépôt privé | Identifiant d'une clé SSH enregistrée dans Dokploy. |

Cette commande liste les clés SSH par identifiant, sans leur partie privée :

```bash
curl -fsS -H "x-api-key: $DOKPLOY_API_KEY" "$DOKPLOY_URL/api/sshKey.all" \
  | node -e 'for (const { sshKeyId, name } of JSON.parse(require("node:fs").readFileSync(0))) console.log(sshKeyId, name)'
```

## Ce que fait `deploy`

- **Application.** Une application Docker Compose, clonée depuis git. `--wait`
  suit le déploiement jusqu'à ce que l'URL réponde.
- **Variables.** Dokploy les garde dans un seul texte. `deploy` pose celles dont
  il a une valeur et laisse le reste, y compris les variables et commentaires
  que vous avez ajoutés. Il refuse, en donnant son nom, une valeur qui contient
  `${` (Docker Compose la remplacerait), un retour chariot, ou à la fois `'`,
  `"` et un accent grave. Dokploy ne verrouille pas les secrets : toute personne
  qui a accès à l'application peut les lire.
- **Domaine.** `deploy` attache `DOKPLOY_DOMAIN` en HTTPS avec Let's Encrypt. Il
  ne retire jamais un domaine : après la bascule, retirez vous-même le nom de
  test dans Dokploy.
- **Nom d'hôte déjà utilisé.** Dokploy ne prévient pas, et l'application
  déployée en dernier peut recevoir tout le trafic. `deploy` cherche d'abord
  dans l'instance et s'arrête en nommant l'autre service. `--take-over-domain`
  attache quand même le nom. Une clé aux accès limités ne voit pas tous les
  services.
- **Crons.** Une tâche planifiée par entrée de `vercel.crons`, nommée
  `epsylon cron <chemin>`, en UTC comme sur Vercel. Une tâche que vous avez mise
  en pause le reste, et celles que vous avez créées ne sont pas touchées.

## Postgres

Avant de créer la base, choisissez pour `database.postgres.major` un entier
de 15 à 19 au moins égal à la version majeure de la source et lancez
`epsylon plan`. À partir de Postgres 18, Dokploy monte le répertoire de
données propre à la version, par exemple `/var/lib/postgresql/18/docker`.
Un écart de version bloque `deploy` et apparaît sous `database-version` dans
`status --drift`. Epsylon ne met jamais à niveau une base existante.
Voir [la détection de Postgres et le choix de l’image](deploy.fr.md#postgres).

Les alias détectés `DATABASE_URL_UNPOOLED`, `DIRECT_URL` et `DIRECT_DATABASE_URL`
utilisent la base principale. Le prochain déploiement rétablit les alias
manquants. `status --drift` vérifie chaque nom. Les URL de répliques restent
distinctes.

Quand `init` a détecté Postgres, `deploy` crée `<project.name>-postgres`
(`postgres:16-alpine` par défaut) sans port externe, la démarre et pose les variables de
connexion sur l'application. Il ne modifie et ne supprime jamais une base
existante, et s'arrête si la base a un port externe.

Si vous supprimez une variable de connexion dans Dokploy, le `deploy` suivant la
remet. `--create-database` concerne Coolify et ne change rien ici.

Tout service de l'instance présent sur le réseau partagé de Dokploy peut
atteindre le port de la base. Il lui faut quand même le mot de passe.

### Sauvegardes

Créez d'abord la destination S3 dans Dokploy (S3 Destinations), puis ajoutez :

```yaml
target:
  dokploy:
    backup:
      destinationId: "<id>"
      schedule: "0 3 * * *" # cinq champs, fuseau du serveur Dokploy
      keepLast: 30          # un nombre de copies, pas de jours
compliance:
  backup:
    destinationRegion: FR   # où se trouve le bucket ; doit être dans l'UE
```

Cette commande liste les destinations par identifiant. La réponse de Dokploy
contient aussi leurs clés secrètes, donc gardez le filtre :

```bash
curl -fsS -H "x-api-key: $DOKPLOY_API_KEY" "$DOKPLOY_URL/api/destination.all" \
  | node -e 'for (const { destinationId, name, region } of JSON.parse(require("node:fs").readFileSync(0))) console.log(destinationId, name, region)'
```

Epsylon n'appelle jamais cette route. `deploy` maintient une planification vers
cette destination, ne touche pas aux autres et ne relance jamais celle que vous
avez mise en pause. `status` affiche la dernière exécution ; Dokploy n'en donne
ni la taille ni le fichier.

L'API de Dokploy n'a pas de restauration. `MIGRATION.md` (« Restore a backup »)
donne l'écran et la commande.

### Vérifier les tâches distantes

Après le premier déploiement, exécutez `epsylon status --probe --drift --strict`.
Vérifiez dans Dokploy le serveur et
l’environnement de Postgres, du service web Compose et du service de migration
éventuel. La sauvegarde vise cet identifiant Postgres et cette destination S3.
Chaque cron dépend du Compose web et s’exécute dans le conteneur de l’application.
Ne rattachez aucune tâche au service de migration ni au panneau de contrôle.

1. Vérifiez les droits de lecture, de modification et de suppression des
   doublons pour les deux types de tâches. Si une opération est indisponible,
   vérifiez la version de Dokploy. En cas de rattachement incohérent ou de
   liste incomplète, vérifiez les ressources dans le panneau avant de réessayer.
   Conservez les identifiants enregistrés.
2. Après un échec de sauvegarde, la base peut déjà tourner. Après un échec
   de synchronisation des crons, le déploiement peut être en cours. Vérifiez
   son état puis relancez `epsylon deploy`. Comptez une tâche par chemin et
   une sauvegarde pour la destination. Contrôlez les pauses et le fuseau
   horaire des sauvegardes séparément des crons en UTC.
3. Attendez une exécution planifiée. Rapprochez son heure de celle d’une
   requête authentifiée sur le service web. Vérifiez dans le bucket européen
   qu’un objet récent et non vide existe sous le préfixe configuré (`epsylon/`
   à la création). Le statut de la tâche ne garantit ni la livraison ni la
   possibilité de restaurer les données. Testez la restauration séparément.
   Ne journalisez ni en-têtes, ni URL de connexion, ni identifiants de stockage.

### Modifier l’horaire d’une sauvegarde en sécurité

Sur Dokploy Cloud v0.32.0, une modification simultanée de l’horaire et de
l’état a laissé l’ancienne tâche active malgré `enabled: false`. Sur Cloud
comme en auto-hébergement, cet état décrit la configuration déclarée.
`status` affiche séparément la dernière exécution, qui peut avoir réussi
avant la suspension.

1. Notez les identifiants de la base, de la tâche et de la destination,
   la rétention, le fuseau et l’expression en cours. Dans Dokploy,
   **suspendez la tâche sans modifier l’expression**. Évitez les modifications
   concurrentes. Laissez les transferts en cours se terminer.
2. Comparez l’historique des exécutions et les clés, tailles et dates des
   objets S3 avant et après **deux échéances complètes de l’ancien horaire**.
   Prévoyez le délai de transfert. La rétention peut masquer une nouvelle
   sauvegarde si vous comptez seulement les objets. Si l’ancienne tâche tourne
   encore, répétez la suspension avec son expression initiale et recommencez
   le contrôle.
3. Modifiez `schedule` dans le manifeste, vérifiez `deploy --dry-run` puis
   déployez. Pour une tâche suspendue, Epsylon réapplique la pause avec
   l’ancienne expression et relit son état avant de modifier l’horaire.
   Il vérifie la configuration obtenue avant de supprimer les doublons.
   Observez à nouveau deux échéances. Réactivez séparément la tâche dans
   Dokploy avec la nouvelle expression et vérifiez le prochain envoi planifié.
4. En cas d’échec, vérifiez les droits de lecture et de modification ainsi
   que la tâche dans Dokploy avant de réessayer. Gardez l’identifiant
   enregistré de la base. Évitez de recréer une tâche en cas de réponse ambiguë.

`data.backup.executionWarning` dans `deploy --json` et `status --json` signale
une suspension déclarée. Un changement d’horaire produit aussi un avertissement
au déploiement. Epsylon ne peut observer directement ni le planificateur ni
le bucket. Voir le [test de la 0.8](dogfood/0.8-runbook.md#backup-timers).

## `status`

Pour contrôler une route qui interroge la base, choisissez un chemin public
sur le domaine de l’application. Cet exemple refuse les redirections et
conserve les contrôles du serveur réel et du certificat. Les
[options de la sonde](deploy.fr.md#status) détaillent le résultat JSON.

```sh
epsylon status --probe --probe-path /api/health/readiness --expect-status 200,204 --json
```

`status`, `--probe`, `--drift` et `--strict` fonctionnent comme dans le
[guide Coolify](deploy.fr.md#status), avec ces différences :

- `status` lit le placement réel, y compris sur le Cloud. Avec `--json`,
  `data.placements` liste chaque ressource enregistrée avec `expectedServerId`
  et `observedServerId`. La valeur explicite `null` désigne la machine locale.
  L’absence de l’identifiant observé indique un placement inconnu.
  `unverifiable` explique les métadonnées manquantes ou inaccessibles.
- `--probe` compare le DNS public à l’`ipAddress` du serveur web renvoyée par
  `server.one`, même si le manifeste désigne un autre serveur. La sonde utilise
  l’hôte de l’API uniquement si le placement local est confirmé. Les contrôles
  HTTPS et du certificat utilisent toujours le nom public. Si les métadonnées
  sont indisponibles, `data.probe.server.source` vaut `unavailable` et la sonde
  sort avec le code 1 et `PROBE_FAILED`. Une adresse privée, un CDN, un proxy
  ou un point d’entrée distinct peuvent aussi expliquer un écart. Vérifiez le
  point d’entrée public avant de modifier le DNS.
- `--drift` signale `server-mismatch` pour chaque application, base de données
  ou service de migration sur un autre serveur. La commande sort avec le code
  0 par défaut. Avec `--strict`, les écarts confirmés donnent le code 1 et
  `DRIFT_DETECTED`. `data.drift.skipped` liste les contrôles invérifiables.
  Un contrôle ignoré ne suffit pas à déclencher un échec en mode strict.
- Les échecs d'affilée sont comptés sur les dix dernières exécutions, les seules
  que Dokploy garde.
- `--drift` ne voit pas un autre service qui aurait pris votre nom d'hôte.

Avec `--json`, `data.host` vaut `dokploy`. Les autres champs gardent leur nom :
`serviceUuid`, `applicationUuid` et `database.uuid` contiennent des identifiants
Dokploy.

## Bascule

Suivez la liste « Cutover » de `MIGRATION.md`. La copie des données demande un
accès SSH au serveur Dokploy, car son API n'a pas d'import.

Une fois que le DNS pointe vers le serveur, **rechargez Traefik** (Web Server,
Traefik, Reload) si le certificat reste non fiable. Traefik le demande quand le
nom est attaché, échoue tant que le DNS est encore chez Vercel, et ne réessaie
pas tout seul.
