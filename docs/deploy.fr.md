# Déployer une application Next.js sur Coolify

[English](deploy.md) · Français

Ce guide va d'un dépôt Next.js à une application en HTTPS sur Coolify. Pour
Dokploy, voir [deploy-dokploy.fr.md](deploy-dokploy.fr.md). Il ne
certifie pas la conformité au RGPD : `check` signale seulement des manques
techniques.

Installez [Epsylon 0.9.0](release/0.9.0.md) avec Node.js 24 ou plus.

```bash
npm install -g epsylon@0.9.0
epsylon --version
epsylon --help
```

Depuis ce dépôt, `pnpm install && pnpm build` puis `node dist/cli.js`, ou
`pnpm dev`, lancent les mêmes commandes.

Pour passer d’une version 0.5 à 0.8 à la 0.9, suivez le
[guide de mise à niveau et sa matrice de compatibilité](release/upgrade-0.9.fr.md).

La [répétition de la 0.9](dogfood/0.9-runbook.md) utilise une route Prisma
qui exige 42 lignes à la révision attendue. Si une migration échoue,
vérifiez d’abord son historique et l’identifiant du déploiement. L’ancienne
application peut encore répondre 200. Une sonde ne relance aucun déploiement.

## Diagnostic local

Lancez `epsylon doctor` avant `init` ou après une modification des dépendances.
La commande fonctionne sans identifiants ni manifeste pour les deux hébergeurs.
Si `epsylon.yaml` existe, elle tient compte de vos réglages. Elle ne modifie
aucun fichier du projet, n’installe aucun paquet, n’exécute aucun script
du projet et ne contacte pas l’hébergeur.

```bash
epsylon doctor
epsylon doctor --cwd apps/web --json
```

À la racine d’un espace de travail pnpm, choisissez une application de la
liste avec `--cwd`. Le diagnostic vérifie le fichier de verrouillage à la
racine et analyse les variables de build et les risques de migration de
l’application choisie. Il affiche la version active de Node.js, cherche Git,
Docker et le gestionnaire de paquets dans le PATH et essaie
`docker compose version --short`. Il ne démarre pas le moteur Docker et ne
lance pas le gestionnaire de paquets pour vérifier sa version.

Chaque entrée de `data.checks` contient `id`, `operation`, `status` et
`message`. Un même contrôle peut produire plusieurs résultats.

| Statut | Exemple et suite à donner |
| --- | --- |
| `pass` | Le fichier de verrouillage satisfait aux vérifications locales disponibles. |
| `warning` | Vérifiez un éventuel secret de build ou installez Docker pour les builds locaux. Docker est facultatif en local pour un build distant. |
| `skipped` | Sans Docker, Compose reste à vérifier. Si les métadonnées des dépendances sont invérifiables, suivez la commande proposée dans une copie propre. |
| `error` | Sélectionnez une application, réparez le fichier de verrouillage requis ou retirez les migrations de la chaîne de build. |

Tout résultat `error` entraîne le code de sortie **1** et figure dans
`errors`. Sinon le code vaut **0**, même en présence d’avertissements ou de
contrôles ignorés. Un diagnostic réussi ne garantit pas la réussite du build
ou du déploiement.

### Préparation au déploiement

Lisez d’abord `data.readiness.status` et `nextAction`. Les six groupes de
`groups` couvrent la configuration, les dépendances, l’environnement,
les migrations, la construction de l’image et la santé de l’application.
Chaque constat indique `blocker`, `warning`, `pass`, `unknown` ou `stale`.
Suivez le conseil `action`. Le champ `checkIndex` renvoie à l’entrée de
`data.checks` en comptant à partir de zéro. Les constats propres au rapport
contiennent directement un `message`. Un blocage donne `blocked`. Un
avertissement ou une vérification inconnue ou périmée donne `partial` en
l’absence de blocage. Seul un succès dans tous les groupes donne `ready`.

Après vérification du plan et des valeurs de test, enregistrez le résultat
**hors du contexte de compilation**, y compris hors de la racine du workspace.
Adaptez la route publique à votre application.

```sh
result=$(mktemp)
epsylon build --smoke --probe-path /api/health --expect-status 200 --json > "$result"
epsylon doctor --build-result "$result" --json
```

Le diagnostic lit le résultat sans relancer le test. Un build seul laisse la
santé inconnue. La présence de Docker et `--build-log` ne confirment aucun
succès. Une modification des fichiers générés ou des métadonnées du dépôt,
y compris d’un paquet partagé, peut périmer le résultat. Utilisez un fichier
local de confiance. La comparaison des métadonnées ne détecte pas les
changements du terminal ou de fichiers externes. Relancez le test après
tout changement de valeurs. Un ancien format ou un résultat illisible ou
invalide ne confirme aucun succès. Voir les [limites](adr/0019-readiness.md).

Le code de sortie historique reste inchangé. Un test local échoué peut donner
`blocked` avec un code 0 pour `doctor`. En CI, lisez le rapport et contrôlez
aussi le code de sortie de `build`. Utilisez `status --probe` pour le service
déployé. Lancez `epsylon check` séparément pour les règles techniques de
conformité comme la région d’hébergement et les sauvegardes. Ces commandes
ne certifient pas la conformité au RGPD.

### Mode standalone de Next.js

Le Dockerfile copie `.next/standalone`. Le contrôle `next-config` analyse
`next.config.js`, `.mjs`, `.ts` ou `.mts` dans l’application choisie sans importer le
fichier. Dans `doctor --json`, `data.nextConfig.file` et `findings` indiquent
le réglage, son état, les indices et la correction proposée. Un réglage
compatible passe le contrôle. Une option absente ou indéterminée produit
un avertissement. Une incompatibilité avérée, par exemple un export statique ou un `distDir` personnalisé,
produit une erreur. Vérifiez que vous souhaitez utiliser un serveur Node
avant de renoncer à l’export statique.

Pour un serveur Node, utilisez `output: "standalone"`. Pour une application
d’un monorepo pnpm, donnez aussi à `outputFileTracingRoot` le chemin absolu
de la racine du monorepo. Depuis `apps/web`, utilisez
`resolve(import.meta.dirname, "../..")` avec `resolve` importé de `node:path`
en module ES ou `require("node:path").resolve(__dirname, "../..")` en
CommonJS. Les paquets partagés restent ainsi dans l’image et le serveur
se trouve dans `.next/standalone/apps/web/server.js`. Une variable
d’environnement ou `process.cwd()` ne suffit pas à confirmer cette racine
par analyse statique.

Sélectionnez la même application à chaque
étape. Omettez `--cwd apps/web` depuis son dossier. Sauvegardez vos
modifications et arrêtez les autres processus qui écrivent dans les
fichiers concernés. Remplacez `PREVIEW_ID` par l’identifiant du diff vérifié.

```bash
epsylon doctor --cwd apps/web
epsylon fix --cwd apps/web
epsylon fix --cwd apps/web --apply PREVIEW_ID
epsylon fix --cwd apps/web --json
```

`fix` affiche l’application, le fichier, le motif et un diff unifié sans
écrire. Sur les lignes scindées, `[unchanged]` masque le contenu existant.
Avec `--json`, consultez `data.app`, `data.file`, `data.reason`, `data.action`
et `data.next`. Seules les actions `preview` et `applied` incluent
`data.previewId` et `data.diff`. Un résultat `manual` demande une intervention
manuelle. `unchanged` indique que les réglages standalone conviennent déjà.
Ces deux résultats ne permettent aucune écriture.

Après application, vérifiez que `fix` indique `unchanged`. Un identifiant
périmé, une autre application ou une proposition modifiée entraîne un code
de sortie 1. Vérifiez le diff local et les permissions, réglez les conflits,
puis examinez une nouvelle proposition. Aucune sauvegarde n’est conservée.
Lancez `doctor` pour les autres contrôles et `init` séparément pour le manifeste.

En 0.8, utilisez `epsylon init --fix-next` puis `epsylon init --fix-next --apply PREVIEW_ID`. Cette commande reste disponible en 0.9. Son option
`--dry-run` sert à la prévisualisation. Utilisez l’identifiant de la même commande.

L’outil ajoute les options manquantes à un objet littéral ou crée
`next.config.mjs`. L’objet peut être défini directement ou via une constante
utilisée uniquement pour l’export. La 0.9 reconnaît également les formes
suivantes sans charger les plugins.

- `withBotId(config)` avec un import nommé depuis `botid/next/config`.
- `createMDX()(config)` avec un import nommé depuis `fumadocs-mdx/next`.
- `plugins.reduce((config, plugin) => plugin(config), base)` si `plugins`
  est un tableau constant utilisé une seule fois et contenant uniquement
  `withBotId` ou `createMDX()`.

Les imports nommés peuvent avoir des alias. Dans ces configurations,
une décomposition conditionnelle est acceptée si ses deux branches sont
des objets littéraux dont les seules clés possibles sont `basePath`,
`assetPrefix` et `redirects`. Traitez manuellement les autres plugins, les
décompositions ambiguës, les clés calculées, les modes de sortie
incompatibles, les fichiers multiples et les liens. L’ordre des plugins
est conservé. Un plugin peut encore modifier les options à l’exécution.
Construisez l’image et vérifiez le serveur et les fichiers publics.

Pour annuler, retirez uniquement les lignes et l’import ajoutés ou supprimez
le nouveau fichier si vous ne l’avez pas modifié depuis. Dans les comparatifs,
comptez séparément les corrections validées et les builds sans modification.

### Téléchargements de SWC et de Prisma en réseau restreint

Conservez la sortie texte de BuildKit dans un fichier privé hors du contexte
de build. Depuis le répertoire où vous avez enregistré le fichier, lancez
la commande suivante.

```sh
epsylon doctor --cwd ./apps/web --build-log ./build.log --json
```

Le chemin de `--build-log` est relatif au répertoire du terminal. Le diagnostic
lit les 128 derniers Kio d’un fichier ordinaire et renvoie au plus 12 entrées
dans `data.artifactDiagnostics`. Chacune précise le composant (`swc` ou
`prisma-engine`), l’étape (`install`, `generate`, `build`, `runtime` ou
`unknown`), la cause et un conseil prédéfini. Le rapport ne reproduit aucun
extrait, chemin ou identifiant du journal. Ces avertissements décrivent
une exécution passée. Un fichier absent ou illisible produit une erreur.
Une liste vide signifie qu’aucun échec reconnu n’a été trouvé. Utilisez
un extrait privé si la première erreur a été tronquée.

La même option accepte un journal local du serveur Next.js.
`data.pageDiagnostics` fournit jusqu’à 12 résultats avec la phase
(`page-collection`, `prerender` ou `runtime`), la cause, les indices et
l’action conseillée. Doctor indique la racine ou une route statique reconnue
dans le projet. Si les indices sont ambigus, la cause reste inconnue.
Vérifiez séparément les entrées manquantes et les appels externes en échec.
Un téléchargement SWC réussi ne change pas les besoins en base de données
à l’exécution. Doctor n’active aucun proxy et ne contacte aucun service.
Voir les [essais isolés](spikes/page-failures-0.9.1.md).

| Cause | Vérification |
| --- | --- |
| `network` | Vérifiez le DNS, les certificats et l’accès au proxy ou au cache autorisé depuis l’étape concernée. L’installation des paquets peut réussir avant un échec du téléchargement par Node. |
| `package` | Vérifiez la version, le registre et les dépendances facultatives. Consultez les [conseils de Next.js sur SWC](https://nextjs.org/docs/messages/failed-loading-swc) et contrôlez le paquet cible, par exemple `@next/swc-linux-x64-musl` pour Alpine x64. Vérifiez et versionnez le fichier de verrouillage puis relancez l’installation figée. |
| `platform` | Alignez le processeur, le système et la libc. Régénérez Prisma pour la cible. Évitez de copier des dépendances natives entre plateformes. |
| `native-library` | Comparez `data.prisma` avec l’erreur de chargement. Répéter le téléchargement ne fournira pas une bibliothèque `libssl.so.1.1` absente. Alignez les images, OpenSSL et les cibles Prisma comme indiqué ci-dessous. |
| `unknown` | Examinez la première erreur localement. Un échec générique du chargement ou du contrôle d’intégrité ne suffit pas à en déterminer la cause. |

La [reproduction en réseau restreint](spikes/artifacts-0.9.md) utilise un
proxy approuvé pour les paquets et active le [proxy de Node](https://nodejs.org/api/cli.html#node_use_env_proxy1)
avec `NODE_USE_ENV_PROXY=1` uniquement pour la seconde compilation. Epsylon
n’active jamais cette option automatiquement. Pour un build déconnecté,
préparez un cache de confiance pour chaque version, processeur et libc.
Un [miroir des moteurs Prisma](https://www.prisma.io/docs/orm/reference/environment-variables-reference#prisma_engines_mirror)
doit inclure les binaires et les sommes de contrôle. Conservez les
vérifications TLS et d’intégrité. Fournissez les identifiants via les
[secrets BuildKit](https://docs.docker.com/build/building/secrets/) pour
la seule commande concernée. Excluez-les des arguments Dockerfile, des
variables persistantes, des couches d’image, des caches et des journaux.

### Proxy de téléchargement autorisé

Pour un build local, vérifiez que le moteur de build peut joindre le proxy
HTTP(S) approuvé et récupérer les images de base. Utilisez BuildKit avec
montage des secrets en variables d’environnement et une image compatible
avec le [proxy de Node](https://nodejs.org/api/cli.html#node_use_env_proxy1)
(22.21 ou plus sur la branche 22, ou 24 et plus, hors 23). Remplacez
l’adresse de cet exemple par celle de votre proxy.

```sh
EPSYLON_ARTIFACT_PROXY=http://proxy.example.org:3128 epsylon build --artifact-proxy
```

Cette option lit uniquement l’environnement du processus. Les identifiants,
chemins, paramètres d’URL et déclarations de proxy dans `environment.variables`
sont refusés. Transférez les règles spécifiques au Dockerfile dans le
`.dockerignore` racine avant de retirer le fichier spécifique. Après
vérification du plan, Epsylon transmet la recette sur l’entrée standard
sans réutiliser les couches. Un secret BuildKit fournit le proxy aux étapes
de préparation, d’installation, de génération Prisma et de compilation.
Les étapes Node activent `NODE_USE_ENV_PROXY=1`. Vérifiez les scripts et
le proxy avant utilisation. Les scripts peuvent lire l’adresse, et certains
outils ignorent ces variables. Limitez les sorties au niveau du réseau.

Les scripts, fichiers générés, téléchargements des images de base,
conteneurs en exécution et builds distants restent inchangés. Sans cette
option, Docker conserve son comportement réseau habituel. Les contrôles
TLS et d’intégrité restent actifs. En cas d’échec, consultez
`data.artifactDiagnostics`. Une bibliothèque native absente exige toujours
une image ou une cible compatible. Voir [l’essai isolé](spikes/repair-downloads-0.9.md).

### Moteurs Prisma et Docker

Si Prisma est détecté, `doctor --json` fournit `data.prisma.images` et
`data.prisma.findings`. Vérifiez les chemins du paquet et du schéma, les
versions résolues, le générateur et `binaryTargets`. Le diagnostic utilise
les fichiers de verrouillage npm et pnpm, y compris pour les dépendances
compilées du monorepo, puis les versions exactes déclarées. Une version
absente, une expression calculée ou une image non reconnue reste indéterminée.

Le contrôle suit les étapes de build et d’exécution de `.epsylon/Dockerfile`
si ce fichier existe. Un nouveau `plan` utilise la version de Node du
manifeste sur Alpine aux deux étapes et écrase les retouches du Dockerfile.
Vérifiez l’architecture, les bibliothèques et les fichiers générés dans les
images réellement utilisées.

| Famille d’image | Exemple de moteur natif pour x86-64 |
| --- | --- |
| Alpine 3.17+ avec musl et OpenSSL 3 | `linux-musl-openssl-3.0.x` |
| Debian Bookworm avec glibc et OpenSSL 3 | `debian-openssl-3.0.x` |

Consultez la [matrice Prisma](https://www.prisma.io/docs/orm/v6/reference/prisma-schema-reference#binarytargets-options)
pour les autres architectures. Avec Alpine et OpenSSL 3, la cible x86-64
exige au minimum la CLI Prisma 4.8.0 et la cible ARM64 la version 4.10.0.
Une cible exclusive pour la mauvaise
bibliothèque C ou un conflit avéré de version OpenSSL produit une erreur.
`native` dépend du milieu de génération. [Taxonomy](spikes/public-apps-0.8.md)
a échoué avec Prisma 4.13 faute de `libssl.so.1.1`. Sur Alpine récent,
[la détection d’OpenSSL peut se rabattre sur la version 1.1](https://www.prisma.io/docs/orm/reference/system-requirements).
Mettez à niveau la CLI et le client ensemble, actualisez le verrouillage et
régénérez le client sur la plateforme cible. Évitez les bibliothèques
obsolètes. Sans moteur natif, vérifiez séparément l’adaptateur et les outils
de migration. MySQL et SQLite restent à gérer en dehors d’Epsylon.
Le diagnostic ne modifie ni le fournisseur ni les dépendances.

### Quand l’application a-t-elle besoin d’une variable ?

Lancez `epsylon doctor --cwd apps/web --json` dans un monorepo, ou omettez
`--cwd` à la racine de l’application. Consultez `data.environmentInputs`
avec `data.buildInputs`. Chaque entrée décrit une variable.

- `phase` résume les usages observés au build (`build-only`), à l’exécution
  (`runtime-only`), aux deux étapes (`shared`) ou à un moment indéterminé
  (`unknown`). Un module partagé peut être chargé pendant la collecte des
  pages et au démarrage du serveur. `evidence` donne les chemins et les
  indices. Pour un accès calculé comme `process.env[key]`, seul
  l’emplacement figure dans `data.dynamicEnvironment`.
- `requirement` précise si la variable est obligatoire (`required`),
  conditionnelle (`conditional`), facultative (`optional`) ou si le besoin
  reste indéterminé (`unknown`). Vérifiez les conditions, les valeurs de
  repli et le format attendu (`shape`). Rallly compare par exemple
  `NEXT_PUBLIC_SELF_HOSTED` à un booléen sous forme de chaîne. La variable
  facultative `NEXT_PUBLIC_COOKIE_DOMAIN` attend un domaine enregistrable
  sans protocole, port ni chemin. `SECRET_PASSWORD` exige au moins 32
  caractères. Le diagnostic décrit ces contraintes sans tester vos secrets.
- `settings` reprend les options du manifeste (les réglages détectés avant
  `init`), ou `null` si le nom manque. `delivery` et `action` permettent
  de résoudre les écarts. Réservez les arguments de build `NEXT_PUBLIC_`
  aux données publiques. Renommez toute variable privée marquée `blocked`.
  Pour un contrôle au démarrage comme celui d’`APP_SECRET` dans Umami,
  fournissez une valeur privée avec `deploy --env-file`. Examinez séparément
  les contrôles conditionnels du build. Réservez `build: true` aux builds
  de confiance qui exigent un secret BuildKit. `init --update` conserve
  les réglages des variables déjà vérifiées.

Pour vérifier les formats publics dans un seul fichier, lancez
`epsylon doctor --cwd apps/web --env-file ../public.env --json`.
Le chemin est relatif au répertoire de lancement. Doctor compare les entrées
du fichier aux schémas publics de domaine de cookie et de chaîne booléenne
reconnus. Il ignore les valeurs du shell, ne révèle aucune valeur, ne change
aucune option et ne valide aucun accès privé. `data.publicBuildInputs` indique
la racine sélectionnée, le nom, les emplacements et l’état de chaque entrée.
`missing` inclut les affectations vides, `invalid` signale un format incorrect
et `matches` confirme uniquement la syntaxe. Vérifiez séparément que le
domaine est enregistrable. Une simple comparaison ou des indices divergents
nécessitent un examen manuel (`manual`). Vérifiez si les entrées facultatives
sont utiles avant de les définir.

L’analyse inclut les dépendances du monorepo qui ont une étape de build.
Elle n’exécute aucun code applicatif. Vérifiez manuellement les appels
non résolus et les clés dynamiques.

### Accès à la base pendant le build

Lisez `data.databaseAccess` avec `data.buildInputs` et `data.migrationRisks`.
Chaque entrée indique l’emplacement, la phase, le degré de certitude,
les indices et la suite à donner. Une validation confirmée identifie une
exigence du code. Le diagnostic ne l’exécute pas et ne teste pas le réseau.

| Phase | Vérification |
| --- | --- |
| `collection` | Vérifiez les imports. La création du client ou la validation peut échouer avant le rendu. Différez l’initialisation si elle dépend de variables disponibles au démarrage. |
| `validation` / `build-input` | Vérifiez le nom de la variable et le script qui l’utilise. Une URL valide peut pointer vers une base inaccessible. |
| `build-query` / `prerender` | Examinez le script, le module ou la route indiquée. Déplacez les lectures de données actualisées au moment de la requête, par exemple avec [connection()](https://nextjs.org/docs/app/api-reference/functions/connection) avant la lecture. Si la génération statique exige des données, utilisez une base isolée accessible depuis le conteneur de build. Réservez les secrets aux builds de confiance. |
| `runtime` | Vérifiez la connexion depuis l’application démarrée. Gardez les identifiants à l’exécution. |
| `uncertain` | Examinez les fonctions intermédiaires, les paramètres dynamiques et le cache. L’analyse reconnaît les appels directs courants et ne suit pas tous les imports. |
| `migration` | Retirez les mutations de l’installation et du build. Vérifiez la commande de migration avant de déployer. `plan` continue de bloquer les scripts à risque. |

Le rapport peut indiquer à la fois une validation et une requête pour
la même URL. Aucun de ces indices n’active les secrets de build.

`doctor` et l’aperçu de `fix` précisent la route (`route`), la nature de
l’opération (`kind`) et, pour les fonctions liées, l’appel (`via`) dans
`data.databaseAccess`. Un import conditionnel laisse un doute sur l’exécution.
Dans le starter SaaS, `/pricing` appelle Stripe (`external-request`).
L’import du client Postgres ne prouve aucune requête. Dans la démo Prisma,
comparez la lecture à l’exécution sur `/` au prérendu possible sur `/posts`.
Vérifiez chaque emplacement (`source`) et le degré de certitude (`confidence`).

Pour afficher des données à jour dans une page App Router, voici un exemple
à adapter avec un client Prisma existant.

```tsx
import { connection } from "next/server"

export default async function Posts() {
  await connection()
  const rows = await prisma.post.findMany()
  return <p>{rows.length}</p>
}
```

Une lecture au chargement du module précède toujours `connection()`.
Différez-la aussi. Avec le Pages Router, envisagez `getServerSideProps`.
Le rendu à la demande peut réduire la mise en cache, exige une base disponible
à l’exécution et empêche l’export statique. Pour conserver un rendu statique,
envisagez un instantané vérifié ou des données explicites issues d’une base
de test isolée. Ne connectez jamais la production au build de l’image.
Un secret de build ne fournit aucun accès réseau.

Ces recommandations restent manuelles. `fix --apply` laisse le code des
pages et le cache intacts. Dans le dépôt Epsylon, lancez
`pnpm test:compose next-postgres-app` pour compiler hors réseau après
installation des dépendances, vérifier la lecture de lignes Postgres
à jour et tester la même image hors réseau avec et sans secret.

## Ordre

Pour une nouvelle application, examinez les avertissements de `doctor`
et les propositions de `fix` avant de poursuivre. Chaque modification
nécessite un accord séparé. Pour un projet existant, commencez par
`epsylon init --update --dry-run` et conservez les identifiants.

```bash
epsylon doctor
epsylon fix
epsylon init
epsylon fix --build-inputs
epsylon fix --migrations
epsylon plan
epsylon check
# Facultatif avec Docker local et des valeurs de test
epsylon build --smoke
# Vérifiez, commitez et poussez les fichiers générés avant le déploiement.
epsylon deploy --dry-run
# Vérifiez les changements proposés sur Coolify.
epsylon deploy --wait
```

| Commande | Résultat |
| --- | --- |
| `init` | Écrit `epsylon.yaml`. Refuse un dépôt qui n'est pas en Next.js. `--update` met à jour un manifeste existant à partir du dépôt et garde `target`, `compliance`, le nom du projet et vos variables (`--dry-run` affiche seulement les changements). `--force` le remplace entièrement, `applicationUuid` compris. `--target dokploy` écrit un manifeste pour [Dokploy](deploy-dokploy.fr.md). |
| `plan` | Écrit `.epsylon/Dockerfile`, `.epsylon/docker-compose.yml` et `.epsylon/MIGRATION.md`, `.epsylon/docker-compose.local.yml` si Postgres est détecté, ainsi que `.epsylon/vercel-routing.mjs` quand `vercel.json` a des redirections, en-têtes ou réécritures (à importer dans `next.config`, voir `MIGRATION.md`). Aucune valeur secrète n'y est écrite. |
| `check` | Évalue les règles fournies et affiche un rapport. `--report` écrit aussi `.epsylon/COMPLIANCE.md`. |
| `deploy` | Crée ou met à jour une application Coolify, et avec Postgres une base Coolify, et enregistre leurs identifiants. |
| `status` | Lit l'application enregistrée, son dernier déploiement, sa base et sa sauvegarde. `--drift` liste ce qui diffère du manifeste. Ne modifie rien. |

Chaque commande accepte `--json` (un seul objet JSON sur la sortie standard,
sans texte autour) et `--cwd <chemin>`.

Avec Dokploy, `target.dokploy.serverId: null` sélectionne la machine locale
si l’instance auto-hébergée le permet. Un identifiant entre guillemets comme
`"srv_eu_1"` sélectionne un serveur de déploiement actif.
Sur Dokploy Cloud ou une instance qui exige un serveur distant,
renseignez-le avant `deploy --dry-run`. L’application, la base et le service de
migration doivent partager le même serveur et le même environnement.
En cas d’écart, rétablissez
la sélection d’origine avant de réessayer. Voir [placement et reprise](deploy-dokploy.fr.md#placement-et-reprise).
Sur Dokploy, [status](deploy-dokploy.fr.md#status) compare les identifiants
réels au manifeste avec `--drift`. La sonde `--probe` vérifie l’adresse du
serveur web réel et conserve le domaine public pour HTTPS. Vérifiez le point
d’entrée si le DNS diffère.

## Image locale

Après `epsylon plan`, utilisez un moteur Docker local avec BuildKit et la
prise en charge de `COPY --exclude`. Pour un membre de workspace pnpm,
ajoutez `--cwd apps/web` à chaque commande. Epsylon vérifie que le membre
appartient au workspace et utilise sa racine comme contexte de compilation
pour les deux hébergeurs. Pour une application seule, il utilise son dossier.

```sh
epsylon build --env-file ../test.env
epsylon build --smoke --env-file ../test.env --probe-path /api/health --expect-status 200 --timeout 300 --json
```

- Relisez le dépôt, les scripts d’installation et de compilation et
  `database.migrations`. La compilation exécute du code du projet et peut
  télécharger des dépendances. Elle ne contacte aucun hébergeur, ne pousse
  aucune image et ne modifie aucun fichier du projet. Si les fichiers Docker
  sont absents ou périmés, vérifiez `epsylon.yaml` et relancez `epsylon plan`.
  Si le workspace ou l’installation ont changé, lancez d’abord
  `epsylon init --update` et relisez les changements.
- Utilisez des valeurs de test. Le chemin du fichier facultatif est relatif au
  répertoire du terminal. Placez-le hors du contexte ou utilisez un fichier
  ordinaire nommé `.env*`. La copie des sources exclut les fichiers dotenv.
  Excluez les autres identifiants locaux avec `.dockerignore` et vérifiez les
  fichiers d’installation explicites. Comme pour `deploy`, les valeurs non
  vides du terminal ont priorité. Les paramètres de la machine comme le
  proxy doivent venir du fichier. Fournissez les arguments publics
  `NEXT_PUBLIC_*` obligatoires et tous les secrets `build: true`. BuildKit
  monte ces secrets uniquement pendant le script de compilation. Ce script
  peut lui-même intégrer des valeurs aux fichiers produits. Par défaut,
  `build` ne lance ni application ni migration. Il conserve une image locale
  avec un tag unique et affiche la commande `docker image rm` exacte.
- `--smoke` exige aussi les variables obligatoires à l’exécution. Retirez les
  paramètres de connexion comme `DATABASE_URL`, `DIRECT_URL` et `PGHOST` du
  terminal et du fichier. Les bases externes, Prisma Accelerate et Valkey ne
  sont pas pris en charge. Pour PostgreSQL géré, la commande crée une base
  vide de la version majeure prévue sur un réseau interne avec des identifiants
  temporaires et un stockage en mémoire. Seule la migration prévue au plan
  s’exécute avant le démarrage. Son échec arrête le test. Sans PostgreSQL,
  le réseau de l’application est désactivé. Aucun port n’est publié.
- La sonde effectue jusqu’à 12 requêtes GET dans le conteneur sur le port
  3000. Par défaut, elle interroge `/` et accepte les réponses 2xx ou 3xx
  sans suivre les redirections. Choisissez un chemin public sans paramètres
  et des codes de 200 à 599 séparés par des virgules. Le délai par défaut est
  de 900 secondes, compilation comprise. La réponse confirme la disponibilité
  HTTP. Vérifiez séparément les données.
- `--json` fournit `data.stage`, `image` (identifiant et tag), `elapsedMs`,
  `probe`, `remove` et `cleanupFailures`. Un échec renvoie le code 1. Le test
  supprime ses conteneurs, son réseau et ses tags après succès, échec,
  expiration ou interruption. En cas d’échec du nettoyage, inspectez les noms
  signalés et supprimez uniquement ces ressources. Docker conserve les images
  de base et les couches en cache. Consultez `docker system df` et vérifiez
  l’usage partagé du cache avant tout `docker builder prune`.

### Compilation automatique expérimentale

Après `epsylon init`, vérifiez `epsylon.yaml`, le contexte Docker et les
scripts du projet. Utilisez un projet de confiance et un moteur Docker
local avec BuildKit. Pour essayer le mode standalone, lancez ces commandes
depuis le dossier de l’application. Omettez `--env-file` si le terminal
fournit déjà toutes les valeurs de test requises. Cet exemple affiche le
résultat JSON et le code de sortie même en cas d’échec.

```sh
result=$(mktemp) || exit 1
status=0
epsylon build --auto --env-file ../test.env --json > "$result" || status=$?
cat "$result"
printf 'Code de sortie %s\n' "$status"
rm "$result"
```

Pour un membre pnpm, ajoutez `--cwd apps/web` depuis la racine du workspace.
Si nécessaire, réglez `--timeout` en secondes. Le CLI génère un plan dans
une copie temporaire et vérifie les migrations avant de tenter l’ajout
statique de `output: "standalone"` que peut proposer `epsylon fix`. Il peut
créer une configuration absente ou conserver une configuration compatible.
Une liste `data.auto.edits` vide peut aussi indiquer un refus.

#### Interpréter le résultat

| [Exemple testé](spikes/automatic-0.9.1.md) | Résultat | Vérification |
| --- | --- | --- |
| Stripe Starter (`mickasmt`) | Avec les entrées publiques synthétiques, Epsylon a ajouté `output: "standalone"` dans la configuration Fumadocs du fichier temporaire `next.config.ts`. Docker a construit l’image. | Vérifiez que `data.auto.config.action` vaut `updated`. Sans `NEXT_PUBLIC_GOOGLE_CLIENT_ID`, le CLI renvoie `INPUT_MISSING` avant Docker. |
| BoxyHQ | `PLAN_INVALID` a arrêté la compilation avant toute modification. Le script lance `prisma db push`. | Examinez `epsylon fix --migrations` et l’historique SQL. Une écriture directe du schéma ne peut pas servir de tâche de migration. |
| Rallly (`apps/web`) | `AUTO_CONFIG_UNSAFE` a interrompu la compilation avant Docker. Le simple ajout du mode standalone ne suffit pas pour ce workspace. | Examinez `epsylon fix`, le réglage de l’auto-hébergement et `outputFileTracingRoot`. |

Le code 0 indique que l’image reste disponible en local. Consultez
`data.image` pour son identifiant et son étiquette, puis utilisez la
commande affichée dans `data.remove` pour la supprimer après vos essais.
Le CLI ne démarre ni application, ni base, ni sonde HTTP, ni migration.
Le code 1 signale un refus, un échec, une annulation, une modification
des sources ou un nettoyage incomplet. Consultez d’abord `errors`,
`data.stage` et `data.auto.nextStep`. Si vous disposez d’un journal privé
distinct du résultat JSON, lancez `epsylon doctor --build-log ../build.log`.
Combiner `--auto` avec `--smoke`, `--probe-path`, `--expect-status` ou
`--artifact-proxy` renvoie le code 1.

#### Limites de la copie

- Epsylon copie les fichiers sur disque, y compris les modifications
  locales, les nouveaux fichiers et les autres paquets du workspace pnpm.
  Les règles `.gitignore` imbriquées peuvent aussi exclure des fichiers
  suivis par Git. Les anciens plans, les métadonnées Git, les dépendances,
  les caches, les fichiers dotenv et les chemins habituels des identifiants
  sont exclus. Les liens dangereux sont refusés. Vérifiez les
  [règles de copie](spikes/auto-workspace.md) et `.dockerignore`.
- Les filtres de noms ne détectent pas les secrets inscrits dans le code.
  Utilisez uniquement des valeurs de test. Conservez le fichier dotenv
  explicite hors du workspace ou utilisez un fichier ordinaire `.env*`.
  Les valeurs non vides du terminal sont prioritaires. Les arguments
  publics peuvent se retrouver dans le navigateur. Les montages BuildKit
  sont réservés aux secrets déjà autorisés pour la compilation. Les scripts
  peuvent intégrer ou transmettre ces valeurs. La copie isole les
  modifications. Docker peut exécuter du code et télécharger des dépendances.
- À la fin de l’essai ou en cas d’annulation, Epsylon supprime la copie et
  compare les sources retenues à leur état initial. Vérifiez que
  `data.auto.integrity` vaut `unchanged` et `data.auto.cleanup`, `complete`.
  Les fichiers exclus et les modifications annulées entre les deux lectures
  échappent au contrôle. Epsylon n’annule aucune modification concurrente.
  Inspectez `data.cleanupFailures` et supprimez uniquement les ressources
  restantes identifiées. Un arrêt brutal peut empêcher tout nettoyage.
  Docker conserve son cache partagé et ses images de base.

#### Conserver une modification pour le déploiement

Une compilation locale réussie laisse la configuration et le plan
d’origine intacts. `data.contextStamp` vaut `null`. Un futur déploiement
repart de la révision Git sélectionnée et ne reprend pas cette modification
temporaire. Pour la conserver, lancez `epsylon fix` dans le projet d’origine,
examinez le diff, puis lancez `epsylon fix --apply <preview-id>` avec
l’identifiant de cet aperçu. Régénérez le plan avec `epsylon plan`,
testez-le et enregistrez les changements validés dans Git avant de déployer.
La réparation d’un verrou, l’accès à une entrée privée et la séparation
d’une migration nécessitent chacun une validation distincte.

#### Comparer les quatre modes du benchmark

| Mode | Modifications autorisées sur une copie neuve après initialisation |
| --- | --- |
| Intact | Aucune correction ni configuration manuelle. |
| Assisté | Propositions `fix` examinées et appliquées par identifiant, avec les valeurs synthétiques communes. |
| Automatique | Un appel réel à `build --auto`, avec des modifications temporaires et sans validation supplémentaire. |
| Configuré | Réglages propres à l’application ou modifications manuelles, y compris celles du rendu. |

Le [mode automatique](spikes/automatic-0.9.1.md) a produit 1 image sur 10.
Stripe Starter figure aussi parmi les 3 réussites sur 10 du
[mode assisté](spikes/assisted-0.9.1.md). Comparez chaque mode séparément.
Additionner les scores compterait deux fois la même application. Le banc
d’essai supprime l’étiquette locale après vérification et mesure HTTP et
PostgreSQL séparément. Les [résultats 0.9.0](spikes/public-apps-0.9.md)
reposent sur les validations d’origine.

L’intégration de ce mode au déploiement, la réécriture des migrations
complexes, l’adaptation des images et les corrections du prérendu sont
reportées à la version 0.10.0.

## Prévisualiser un déploiement

Après `epsylon plan`, utilisez les mêmes identifiants, paramètres Git,
domaine et variables applicatives que pour un déploiement réel.

```sh
epsylon deploy --dry-run --env-file .env.production
epsylon deploy --dry-run --env-file .env.production --json
```

Coolify authentifie les lectures avec `COOLIFY_TOKEN`. Epsylon consulte les
projets, les serveurs et, selon le cas, les applications enregistrées, leurs
variables, la base, le stockage S3, les sauvegardes et les tâches planifiées.
Une entrée obligatoire absente, un refus d’authentification ou une ressource
invalide arrête la simulation avec le code 1. `--cwd`, `--take-over-domain`
et `--create-database` simulent les mêmes choix que lors du déploiement.
`--wait` et `--timeout` sont incompatibles avec `--dry-run`.

Extraits du terminal et de `data.changes` dans l’enveloppe JSON version 1
(`data.dryRun` vaut `true`).

```text
Dry run — Coolify, server srv-1, environment production
  create application: shop and deploy
  create build: .epsylon/docker-compose.yml [NEXT_PUBLIC_SITE, BUILD_KEY, EPSYLON_BUILD_ID]
  create environment: Application variables [NEXT_PUBLIC_SITE, BUILD_KEY, EPSYLON_BUILD_ID]
  create domain: https://shop.example.com
```

```json
{"resource":"build","action":"create","detail":".epsylon/docker-compose.yml","variables":["NEXT_PUBLIC_SITE","BUILD_KEY","EPSYLON_BUILD_ID"]}
```

`create` et `update` indiquent les écritures prévues. Une application existante
sera reconstruite même si son domaine reste inchangé (`unchanged`). `delete`
signale une tâche gérée devenue inutile ou un doublon de sauvegarde.
`unknown` indique ce qui reste à vérifier, comme un conflit de domaine ou
les migrations SQL en attente. Le serveur choisi concerne les créations.
La simulation ne modifie aucun fichier, n’envoie aucune valeur applicative,
ne lance ni build ni migration et ne sonde pas le site. Elle ne garantit
ni les droits d’écriture, ni le clonage Git, ni l’état futur du serveur.

### Diagnostiquer un échec

Utilisez `epsylon deploy --wait` pour suivre le build web. Un échec de
migration bloque aussi un déploiement sans `--wait`. Epsylon recherche des
erreurs précises dans les journaux disponibles et affiche un conseil dans le
terminal ou dans `errors[].message` (`DEPLOY_FAILED`, code de sortie 1).
Les lignes des journaux restent privées. Pour `ERR_PNPM_OUTDATED_LOCKFILE`,
régénérez le fichier de verrouillage et commitez-le avec `package.json`.
Si Prisma Client ne s’initialise pas, vérifiez que le schéma est versionné
et exécutez `prisma generate` avant le build.

Si une variable manque, comparez les noms dans `epsylon.yaml` et le fichier
d’environnement, puis vérifiez les besoins du build. Si les indices manquent
ou se contredisent, retrouvez l’identifiant indiqué dans **Deployments** sur
l’application Coolify. Pour une migration, ouvrez l’application de migration
et vérifiez le SQL et l’historique de la base avant toute nouvelle tentative.

## Ce que Coolify construit

`deploy` n'envoie pas le fichier Compose. Il crée une application Coolify avec
le build pack `dockercompose`. Coolify clone le dépôt git (public, ou privé
avec une clé de déploiement : voir plus bas) et lit
`/.epsylon/docker-compose.yml` dans ce clone. Ce fichier ne contient que
l'application : un Postgres détecté tourne dans une base Coolify autonome
(voir « Postgres » plus bas), et `.epsylon/docker-compose.local.yml` l'ajoute
pour une exécution locale.

Commitez et poussez `.epsylon/` sur la branche indiquée plus bas avant le
premier `deploy`. Coolify ne peut pas construire un fichier qui n'existe que
sur votre machine.

Le service généré utilise `build.context: .` et
`dockerfile: .epsylon/Dockerfile`. Coolify résout ce contexte depuis la racine
du dépôt. Une construction locale utilise le même dossier :

```bash
docker compose --project-directory . -f .epsylon/docker-compose.yml build
```

### Commandes d’installation et de build

Avant le build, consultez la sortie de `epsylon init` et `epsylon plan`. Si le
`vercel.json` de l’application définit `installCommand` ou `buildCommand`,
`.epsylon/MIGRATION.md` indique le champ et la commande que l’image exécute.
Epsylon n’exécute et n’affiche jamais la commande Vercel. Comparez-la localement
et intégrez les étapes nécessaires au projet. Dans un workspace pnpm, vérifiez
les réglages Vercel de l’application et lancez les commandes de l’image depuis
la racine du workspace.

Avec `--json`, `data.vercelCommands` liste les champs détectés, le cas échéant.
`data.toolchain` indique le gestionnaire, l’origine de sa version, le lockfile
retenu, les autres candidats et les commandes locales `check` et `repair`.
En cas d’ambiguïté, vérifiez `packageManager` à la racine et retirez les
lockfiles obsolètes. Relancez `epsylon init --update` après un changement.

En 0.9, `doctor` et la prévisualisation de `fix` comparent hors ligne les
dépendances directes aux versions verrouillées. Pour npm (formats 2 et 3),
la comparaison porte sur la racine. Pour pnpm (format 9.0), elle utilise les
entrées `importers` de la racine et de l’application choisie.
`data.toolchain.manifests` détaille les chemins et les résultats. Un lockfile
dans le dossier de l’application ne remplace pas celui du monorepo.

Une dépendance requise absente ou une version hors plage donne `stale`.
Par exemple, Next.js 16.4.6 ne satisfait pas une demande de 16.5.0. Un
simple changement de plage donne `metadata-mismatch`. `unchecked` précise
la raison du contrôle incomplet, par exemple un format non pris en charge,
une entrée absente ou une résolution inconnue comme un lien local.
Un fichier illisible donne `unreadable`. Une installation réelle reste
nécessaire pour les dépendances transitives.

Consultez `data.installWarnings` dans la prévisualisation de `fix` même
quand la configuration Next.js indique `unchanged`. `fix --apply` laisse les
dépendances et lockfiles intacts. Si une mise à jour est nécessaire, lancez
la commande `repair` proposée à la racine d’installation dans une copie propre
avec le gestionnaire sélectionné. Relisez le diff, puis vérifiez-le avec
`npm ci --ignore-scripts` ou `pnpm install --frozen-lockfile --ignore-scripts`.
Dans le benchmark, cette mise à jour compte comme une adaptation manuelle.

### Réparation du lockfile npm

Pour une application Next.js autonome, commencez hors ligne. Vérifiez la
racine sélectionnée, l’origine de la version npm, la commande `npm ci` et
la dépendance directe incompatible. Préchargez une image Docker locale
de confiance `node:<version-sélectionnée>-alpine`. Pour choisir une autre
image par tag ou empreinte, définissez `EPSYLON_NPM_IMAGE` pour les deux
commandes en ligne. Elle doit fournir les versions Node et npm sélectionnées
et un utilisateur `node`. Si la version npm est libre, contrôlez la version
embarquée dans `npmVersion`. La commande ne télécharge aucune image.

```sh
epsylon fix --lockfile
epsylon fix --lockfile --resolve --allow-network
# Examinez le diff complet puis remplacez PREVIEW_ID par l’identifiant obtenu.
epsylon fix --lockfile --apply PREVIEW_ID --allow-network
epsylon fix --lockfile
```

Seul `package-lock.json` v2/v3 du registre public avec des dépendances
semver est pris en charge. Conservez les lockfiles concurrents et confirmez
le gestionnaire de référence. Si npm est confirmé pour une application
autonome, examinez une copie isolée du manifeste et du lockfile npm.
Les workspaces, shrinkwrap, pnpm, Yarn, Bun, sources privées, fichiers
`.npmrc` du projet, correctifs locaux et liens demandent une revue manuelle.

La résolution exécute `npm install --package-lock-only --ignore-scripts`
dans un conteneur jetable avec accès au registre. Vérifiez chaque entrée
modifiée, y compris les dépendances facultatives et transitives. Arrêtez-vous
ici pour refuser. L’application répète la résolution, contrôle l’identifiant
puis exécute `npm ci --ignore-scripts` dans un autre conteneur propre avant
de remplacer le seul lockfile. Un identifiant périmé ou un échec de
vérification préserve l’original. Suspendez les éditions pendant l’application.
Attendez `verified: true` puis `unchanged`. Vérifiez séparément les scripts
avant le build normal. La recette générée conserve `npm ci`.

### Versions de l'image

L'image installe avec la version du gestionnaire de paquets du projet. `init` la
lit dans `packageManager` de `package.json`, puis dans `engines`, puis dans le
lockfile de pnpm. Elle utilise Node.js 22, ou une version plus récente quand
`engines.node` en demande une. Pour choisir vous-même, indiquez les versions dans
`epsylon.yaml`, entre guillemets, et relancez `epsylon plan` :

```yaml
stack:
  packageManager: pnpm
  packageManagerVersion: "10" # ou une version exacte, comme "10.33.0"
  nodeVersion: "24"
  installFiles: # copiés avant l'installation
    - patches
    - pnpm-workspace.yaml
```

Ajoutez à `installFiles` tout autre fichier que l'installation lit, comme un script
appelé par `postinstall`. `init --update` garde vos choix tant que le dépôt les
permet.

Si `postinstall` lance `prisma generate`, exécutez `epsylon init --update`
puis `epsylon plan` sur un projet existant. Epsylon copie `prisma/schema.prisma`
ou `schema.prisma` et la configuration Prisma à la racine avant d'installer les
dépendances. Ajoutez les chemins de schéma personnalisés et les modules importés
par la configuration à `stack.installFiles`. Retirez les migrations des scripts
d’installation et de build avant de lancer `plan`.

### Clients Prisma partagés

Dans un workspace pnpm, lancez `init --update` depuis l’application choisie.
Vérifiez les paquets partagés dans `stack.prismaGenerators`. Epsylon suit
les dépendances `workspace:` directes et transitives et lance la CLI Prisma
locale dans chaque paquet détecté après l’installation. Versionnez le schéma,
la configuration et les dépendances du générateur. La génération doit
fonctionner sans connexion à la base ni secret de build. Si le schéma est
ailleurs, ajoutez au paquet un script d’installation qui lance
`prisma generate` avec les options adaptées.

### Arguments de build

Les variables `NEXT_PUBLIC_*` non secrètes du manifeste sont passées comme
arguments de build, car Next.js les intègre au moment de `next build`. En
changer une demande un nouveau déploiement, pas seulement un redémarrage.

### Variables serveur pendant le build

`init`, `init --update` et `plan` indiquent la source de chaque variable
repérée pour le build et proposent une action. Avec `--json`, consultez
`data.buildInputs` si présent. L’analyse lit le code sans l’exécuter.
`confirmed` indique un contrôle explicite, par exemple une exception levée
au chargement du script de build ou de la configuration Next.js si la variable
manque. Avec `possible`, le besoin dépend d’un import, d’une condition ou du
mode de rendu. Les lanceurs personnalisés, noms calculés et appels indirects
à la base peuvent échapper à la détection.

Vérifiez chaque résultat avant de modifier le manifeste. Les variables
`NEXT_PUBLIC_*` non secrètes sont des arguments publics du build. Réservez
les autres à l’exécution si le build peut s’en passer. La détection n’active
jamais un secret de build. Si un nom apparaît uniquement dans un script,
déclarez-le au besoin. `init --update` conserve vos choix. Laissez les URL
gérées par Epsylon hors du shell et du fichier de variables. Si une page
Prisma interroge Postgres pendant le prérendu, fournir une URL ne suffit pas
à établir l’accès réseau. Reportez la requête au traitement de la demande
HTTP ou utilisez une base isolée accessible au builder. Ne passez jamais
l’URL de la base en argument public.

En 0.9, lancez ces commandes après `init` dans l’application choisie.
Remplacez `CMS_TOKEN` par un nom marqué `approval-required`. Ne passez
jamais sa valeur.

```sh
epsylon fix --build-inputs
epsylon fix --build-input CMS_TOKEN
epsylon fix --build-input CMS_TOKEN --apply PREVIEW_ID
epsylon plan
```

Lisez les indices et les changements YAML avant de valider. Avec `--json`,
`data.environmentInputs` ajoute `decision` et `proposedDelivery` aux
emplacements, exigences, phases et modes de transmission observés. Une
validation obligatoire au build ou dans un module partagé peut justifier
un montage privé. Vérifiez quand le module est importé. L’analyse se limite
à l’application choisie et à ses dépendances de build.

Chaque accord vise une seule entrée de `environment.variables`. La commande
conserve les choix d’exécution ou ajoute une entrée privée si elle manque.
Une nouvelle entrée utilise `required: false` à l’exécution, mais `build: true`
impose une valeur à chaque déploiement. Un `build: false` explicite reste
intact. Examinez manuellement les cas facultatifs, incertains ou dupliqués.
Les arguments publics et les variables réservées à l’exécution ne reçoivent
aucun nouvel accès. Redemandez un aperçu après toute modification des sources
ou du manifeste. Relancez `plan` et contrôlez les montages BuildKit avant le
commit. Pour annuler, restaurez l’entrée concernée. Voici un exemple d’entrée approuvée.

```yaml
- name: CMS_TOKEN
  required: true
  secret: true
  build: true
```

Fournissez la valeur à chaque déploiement avec `deploy --env-file .env.production`
ou dans le shell. Epsylon active les secrets de build de Coolify et monte la
valeur pendant le script de build avec BuildKit. L’application continue à la
recevoir à l’exécution. Utilisez une version récente de Docker qui accepte
les secrets en variables d’environnement et `COPY --exclude`. Gardez les
secrets hors des journaux, des pages statiques et du code envoyé au navigateur.
Le build peut ne pas avoir accès au réseau privé de Postgres. Les scripts
du build peuvent lire tout secret monté. Utilisez une base jetable pour
la validation. Ne donnez jamais accès à la production au build. En local,
`build` et `smoke` refusent toujours les connexions à la base pendant le build.

## Environnement

À définir dans l'environnement du processus. Aucune n'est écrite dans
`epsylon.yaml` ni dans `.epsylon/`.

| Variable | Obligatoire | Rôle |
| --- | --- | --- |
| `COOLIFY_TOKEN` | oui | Jeton d'API (`Authorization: Bearer`) avec les droits **read, write et deploy**. Jamais copié sur l'application. |
| `COOLIFY_URL` | si `target.coolify.apiUrl` vaut `null` | Origine de Coolify, par exemple `https://coolify.example.com`. Le client ajoute `/api/v1`. Utilisez `https://` : `deploy` avertit pour une URL `http://` vers une autre machine, car le jeton et les secrets circuleraient en clair. |
| `COOLIFY_DOMAIN` | oui | Nom d'hôte public. Un nom seul devient `https://`. Un chemin est refusé. |
| `EPSYLON_GIT_REPOSITORY` | oui | URL git que Coolify clone. Avec une clé de déploiement, la forme SSH (une URL HTTPS github.com est convertie). |
| `EPSYLON_GIT_BRANCH` | oui | Branche qui contient déjà `.epsylon/`. |
| `COOLIFY_PROJECT_UUID` | si le jeton voit plusieurs projets | Projet où créer l'application. |
| `COOLIFY_SERVER_UUID` | si le jeton voit plusieurs serveurs | Serveur qui fait tourner l'application. |
| `COOLIFY_ENVIRONMENT_NAME` | non | Nom de l'environnement Coolify. `production` par défaut. |
| `COOLIFY_ENVIRONMENT_UUID` | non | Identifiant de l'environnement. S'il est défini, le nom n'est pas envoyé. |
| `COOLIFY_PRIVATE_KEY_UUID` | pour un dépôt privé | Identifiant d'une clé privée enregistrée dans Coolify. Choisit la route « clé de déploiement ». Pas un secret ; jamais écrit dans `epsylon.yaml`. |

`target.coolify.apiUrl` dans le manifeste l'emporte sur `COOLIFY_URL`. Avec
exactement un projet et un serveur visibles, les identifiants sont facultatifs.

Les valeurs des `environment.variables` du manifeste sont lues dans
l'environnement au moment du `deploy` et envoyées à l'application. Un nom
`secret: true` est verrouillé dans Coolify (`is_shown_once`), et ce verrou est
définitif. `COOLIFY_TOKEN` est ignoré même si le manifeste le liste. Une valeur
obligatoire manquante arrête la commande avant toute création. Avec Postgres,
les variables de connexion sont posées par `deploy` (voir « Postgres » plus
bas) : une valeur pour l'une d'elles dans le shell arrête la commande.

### Variables de l’application

Après la mise à jour, lancez `epsylon init --update` puis `epsylon plan`.
Enregistrez le fichier Compose généré dans Git avant de déployer. Vérifiez
les indicateurs `required` existants, que la mise à jour conserve. Passez
les variables facultatives à `required: false`. Une variable facultative
sans valeur reste absente du conteneur. Une valeur déjà configurée chez
l’hébergeur reste en place.

`init` écarte les noms de plateforme et les lectures propres aux tests, aux
scripts et aux outils. Le guide de migration liste les lectures de `VERCEL_*`
à remplacer. Sur les deux hébergeurs, utilisez `--env-file` pour fournir
`TZ`, `LANG` ou des variables de proxy comme `HTTPS_PROXY`. Epsylon ignore
les valeurs du shell de la machine qui lance le déploiement pour ces noms.

### Valeurs depuis un fichier (`--env-file`)

`--env-file <chemin>` lit les valeurs dans un fichier dotenv plutôt que dans le
shell, par exemple la sortie de `vercel env pull` :

```bash
vercel env pull .env.production --environment=production
epsylon deploy --env-file .env.production --wait
```

- Seuls les noms de `environment.variables` sont lus. Les autres, `COOLIFY_*`
  compris, sont ignorés et listés par nom sur stderr ; les réglages de l'API
  viennent toujours du shell.
- Avec Postgres, les variables de connexion du fichier (`DATABASE_URL` et les
  autres listées sous « Postgres ») sont aussi écartées, et listées : le
  fichier contient l'URL de l'ancienne base, et `deploy` pose la sienne.
- Pour les autres variables de l’application, une valeur non vide du shell
  l’emporte sur le fichier.
- Le fichier accepte `CLÉ=valeur`, `export` en tête, les commentaires `#`, les
  guillemets simples (texte littéral) et doubles (échappements `\n`, plusieurs
  lignes). Une ligne mal formée arrête la commande avant tout appel, avec son
  numéro. Les valeurs ne sont jamais affichées.
- Le chemin est relatif au répertoire courant, pas à `--cwd`.
- **Gardez ce fichier hors de git.** `deploy` prévient si git le suit : les
  valeurs sont alors dans l'historique du dépôt, changez-les.
- Avec `--json`, `data.envFile` liste les noms `used`, `ignored` et
  `setByDeploy`, et `trackedByGit`.

## Dépôt privé (clé de déploiement)

Décision : [ADR-0007](adr/0007-private-git-source.md) (en anglais). Epsylon ne
transmet que l'identifiant d'une clé déjà présente dans Coolify ; il ne lit et
n'envoie jamais la clé elle-même.

Mise en place, une seule fois :

1. Générer une paire de clés pour ce dépôt seulement :
   `ssh-keygen -t ed25519 -N "" -C "coolify-deploy" -f coolify-deploy`
2. Ajouter `coolify-deploy.pub` au dépôt comme **clé de déploiement en lecture
   seule** (GitHub : Settings → Deploy keys ; GitLab : Settings → Repository →
   Deploy keys).
3. Ajouter la clé privée `coolify-deploy` dans Coolify (Keys & Tokens → Private
   Keys), puis copier son identifiant. Supprimer le fichier de clé privée local
   s'il ne sert plus.
4. Déployer avec l'identifiant de la clé et le dépôt :

```bash
export COOLIFY_PRIVATE_KEY_UUID=<identifiant de la clé dans Coolify>
export EPSYLON_GIT_REPOSITORY=git@github.com:owner/repo.git
epsylon deploy --wait
```

`deploy` crée l'application avec `POST /api/v1/applications/private-deploy-key`.
Une URL `https://github.com/owner/repo` est convertie en
`git@github.com:owner/repo.git` ; sur un autre hébergeur, donnez vous-même la
forme SSH (`git@hôte:chemin` ou `ssh://…`).

Coolify fige la clé à la création de l'application. `deploy` s'arrête avec
`DEPLOY_PREREQUISITE`, avant de modifier quoi que ce soit, quand :

- `COOLIFY_PRIVATE_KEY_UUID` est défini mais l'application enregistrée clone un
  dépôt public : supprimez-la dans Coolify (ou mettez
  `target.coolify.applicationUuid` à `null`) et redéployez ;
- l'application enregistrée utilise une clé mais la variable n'est pas définie ;
- Coolify ne connaît pas l'identifiant de la clé (`404 Private Key not found.`).

Une mauvaise clé de déploiement sur le dépôt apparaît comme un échec de clonage
dans le déploiement ; `deploy --wait` le signale comme un déploiement échoué.

## `target.coolify.applicationUuid`

Le champ vaut `null` au départ.

Le premier `deploy` qui crée une application écrit **uniquement** ce champ dans
`epsylon.yaml`. Les commentaires et tous les autres champs restent tels quels.
L'identifiant affiché est celui de l'application Coolify ; en JSON, il est dans
`serviceUuid`.

Un `deploy` suivant avec cet identifiant met à jour la même application : dépôt
git, branche, emplacement du Compose et variables d'environnement. Le manifeste
n'est pas modifié. Le nom d'hôte public n'est renvoyé que si Coolify ne le
connaît pas déjà.

Chaque `deploy` envoie d'abord les variables d'environnement, puis lance un
seul déploiement Coolify (`POST /api/v1/deploy`) : chaque build voit donc les
valeurs à jour. La commande affiche l'identifiant du déploiement
(`deploymentUuid` en JSON).

Par défaut, `deploy` rend la main dès que le déploiement est lancé. Avec
`--wait`, il suit ce déploiement jusqu'à la fin, puis interroge l'URL publique
jusqu'à obtenir une réponse 2xx ou 3xx. Les deux étapes partagent un même
délai, `--timeout` en secondes (900 par défaut). La commande sort en erreur 1
avec `DEPLOY_FAILED` si le déploiement échoue, est annulé, ou si le délai est
dépassé ; le message donne l'identifiant du déploiement pour lire ses logs dans
Coolify. Avec `--json`, `data.wait` contient `deploymentStatus` et `probe`
(`url`, `status`).

```bash
epsylon deploy --wait --timeout 600
```

Les lectures sur l'API Coolify (`GET`) sont tentées jusqu'à trois fois, à 1 s
puis 2 s d'intervalle, quand la connexion échoue ou que Coolify répond 5xx ;
l'erreur indique alors le nombre de tentatives. Les écritures (`POST`, `PATCH`,
`DELETE`) ne sont envoyées qu'une fois : Coolify a pu appliquer une requête
dont la réponse s'est perdue, relancez donc `deploy`.

### Vérifier l’application après le déploiement

```sh
epsylon deploy --wait --probe --probe-path /api/health/readiness --expect-status 200,204 --timeout 600 --json
```

Choisissez une route publique qui lit la base et renvoie une erreur si
la requête échoue. Avec `--probe`, Epsylon attend la fin de ce déploiement,
puis applique au domaine déployé les mêmes contrôles DNS, serveur, TLS et
HTTP que `status --probe`. Cette sonde remplace la requête habituelle sur
`/`. Le déploiement détermine l’hôte. Par défaut, la sonde accepte les
codes 2xx et 3xx sur `/`. Elle ne suit aucune redirection. L’exemple
refuse une redirection vers une page de connexion.

Les options de chemin et de codes nécessitent `--wait --probe`. Le chemin
figure dans le rapport. N’y placez aucun secret. Les mêmes restrictions
que pour [status](#status) s’appliquent. Une combinaison invalide, y
compris avec `--dry-run`, entraîne une sortie 1 avec `DEPLOY_PREREQUISITE`
avant toute écriture chez l’hébergeur.

La sonde utilise le temps restant de `--timeout`. Elle effectue au plus
12 tentatives espacées de cinq secondes, avec dix secondes maximum par
requête HTTPS. Elle s’arrête au premier succès. En cas d’échec, la commande
ne redéploie rien et ne restaure aucune version antérieure. La seule
réponse HTTP ne permet pas d’identifier la révision qui sert la requête.

| Résultat | Code de sortie et vérifications |
| --- | --- |
| `ready` | 0. Le déploiement est terminé et la sonde a réussi. |
| `not-run` | 1, `DEPLOY_FAILED`. Vérifiez l’identifiant du déploiement. Si le déploiement a échoué, a été annulé, ignoré ou reste à confirmer, une ancienne instance ne peut pas valider la commande. |
| `dns-pending` ou `certificate-pending` | 1, `PROBE_FAILED`. Vérifiez tous les enregistrements A et AAAA, le point d’entrée public et l’émission du certificat. |
| `unavailable` ou `timeout` | 1, `PROBE_FAILED`. Vérifiez les droits de lecture du serveur, le nom public et le délai restant. |
| `failed` | 1, `PROBE_FAILED`. Contrôlez la route, les codes attendus et les journaux de l’application. |

En cas d’échec pendant l’attente, retrouvez `data.serviceUuid` et
`data.deploymentUuid` quand ils ont été attribués. `data.wait.deploymentStatus`
donne l’état chez l’hébergeur. `data.health` ajoute `outcome`, `attempts`
et le dernier résultat `probe` avec les champs de `status --probe`.
Une sonde à `null` signifie qu’aucun résultat n’est disponible.
Pour relancer uniquement le contrôle, exécutez

```sh
epsylon status --probe --probe-path /api/health/readiness --expect-status 200,204
```

### Diagnostiquer une application indisponible

Consultez `data.diagnostic.stage`, `evidence` et `nextStep` ou les lignes
correspondantes dans le terminal. Un déploiement terminé peut répondre 500.
Pour une erreur 5xx persistante, Epsylon peut demander une fois les 100
dernières lignes du service web Coolify. Avec `status --probe`, cette
lecture concerne uniquement un domaine rattaché dont le dernier déploiement
est terminé. Vérifiez les horaires, car les journaux peuvent couvrir
d’anciennes requêtes. Le rapport contient des conseils prédéfinis et les
codes observés. Il omet les journaux bruts, les en-têtes et les corps de réponse.

| Étape | Vérification |
| --- | --- |
| `deployment` | Ouvrez le déploiement indiqué et recherchez la première étape du build en échec. |
| `migration` | Vérifiez la tâche de migration et l’historique SQL avant de relancer le déploiement web. |
| `startup` | Pour `EADDRINUSE`, vérifiez la commande de démarrage et le processus qui écoute sur le port 3000. |
| `database` | Pour Prisma `P1001`, vérifiez l’hôte privé de la base, son port et le réseau depuis l’application. Pour `P6001`, vérifiez le protocole et le client généré. |
| `environment` | Comparez les noms requis à l’exécution dans `epsylon.yaml`, le fichier d’environnement et le conteneur. |
| `http` ou `unknown` | Contrôlez le routage et l’heure de la requête. Un code 500 seul ne permet pas de conclure à une panne de base de données. |

Si `diagnostic.logs` vaut `unavailable` ou `inconclusive`, vérifiez les
droits de lecture et consultez le panneau de l’hébergeur. Un refus d’accès
conserve l’échec initial et son code de sortie.

### Nom d'hôte déjà utilisé

Quand `COOLIFY_DOMAIN` est déjà rattaché à une autre ressource Coolify, Coolify
répond `409` et `deploy` s'arrête avec `DEPLOY_PREREQUISITE`, en nommant cette
ressource. Utilisez un autre nom d'hôte, retirez-le de l'autre ressource, ou
relancez avec `--take-over-domain`. Cette option rattache quand même le nom
d'hôte et affiche un avertissement (`domainConflicts` en JSON) : Coolify ne le
retire pas de l'autre ressource, qui continue à recevoir une partie du trafic
tant que vous ne l'avez pas retiré ou supprimée.

Une ancienne valeur qui désigne un **service** Coolify n'est pas une
application. `deploy` crée alors l'application et remplace le champ. Il ne
supprime pas l'ancien service.

Coolify v4 peut renvoyer un identifiant alphanumérique en minuscules ou un UUID
RFC. Les deux formes sont enregistrées dans `target.coolify.applicationUuid`.

## Crons Vercel (tâches planifiées)

Pour chaque entrée de `vercel.crons`, `deploy` maintient une tâche planifiée
Coolify sur l'application ([ADR-0009](adr/0009-vercel-crons-as-coolify-scheduled-tasks.md)).
Chaque exécution appelle le chemin depuis le conteneur `app`, comme Vercel :

```text
wget -q -O /dev/null --header="Authorization: Bearer $CRON_SECRET" 'http://127.0.0.1:3000/api/cron'
```

- La tâche s'appelle `epsylon cron <chemin>` et garde la fréquence Vercel. Une
  requête en échec (4xx, 5xx) marque l'exécution en échec dans Coolify.
- `deploy` synchronise les tâches une fois le déploiement lancé : il crée
  celles qui manquent, met à jour une fréquence modifiée et supprime ses
  tâches dont le chemin a quitté `vercel.json`. Il ne touche jamais aux tâches
  créées à la main et ne réactive jamais une tâche mise en pause par vous ou
  désactivée par Coolify.
- `init` déclare `CRON_SECRET` comme secret facultatif quand il y a des crons.
  Définissez-le (dans le shell ou avec `--env-file`) si les routes vérifient
  l'en-tête.
- Coolify applique les fréquences dans le fuseau horaire du serveur ; Vercel
  utilise UTC. `deploy` prévient quand le serveur n'est pas en UTC.
- Une fréquence qui n'a pas cinq champs, un chemin avec un guillemet, une
  barre oblique inverse ou une espace, ou un chemin de plus de 165 caractères
  environ arrête `deploy` avant tout appel.
- Si la synchronisation échoue après le lancement du déploiement, `deploy`
  sort en erreur 1 en nommant le déploiement ; relancez-le pour terminer.
- Les exécutions ont besoin de `wget` dans l'image. L'image générée
  `node:22-alpine` l'a ; gardez-le si vous remplacez le Dockerfile.

Avec `--json`, `data.crons` contient `tasks` (`path`, `schedule`, `taskUuid`,
`action` : `created`, `updated`, `unchanged` ou `deleted`) et `warnings`.

## Migrations du schéma

Avec Postgres géré, lancez `epsylon init --update` sur un projet existant.
Vérifiez `database.migrations` avant de pousser le code. Choisissez `prisma`
pour `prisma migrate deploy`, `drizzle` pour `drizzle-kit migrate` ou une
liste d’arguments comme `["node", "scripts/migrate.mjs"]` pour votre commande.
Versionnez l’historique des migrations, la configuration et le fichier de
verrouillage incluant l’outil. Ne mettez aucun secret dans les arguments.
Un champ absent ou à `null` désactive les migrations. La détection conserve
un choix explicite de `null`.

Sauvegardez votre travail et examinez la
proposition pour `package.json` après `init`. Restez dans le même dossier.

```sh
epsylon fix --migrations
epsylon fix --migrations --apply PREVIEW_ID
epsylon fix --migrations
epsylon plan
```

Vérifiez les scripts modifiés, les contrôles conservés, le dossier SQL et
la tâche dédiée avant d’appliquer la proposition. Le cas général couvre une
seule migration inconditionnelle de `build` ou `postinstall`, y compris les
appels simples à des scripts nommés et les listes séquentielles `run-s` ou
`npm-run-all`. Les scripts nommés restent disponibles en local. Si Prisma
génère son client dans un dossier personnalisé, la génération peut passer
au build pour conserver le client après l’installation. Pour
`dotenv -c -- drizzle-kit migrate`, vérifiez que la tâche dédiée fournit
la bonne URL à l’exécution.

La tâche Postgres enregistrée doit correspondre à l’outil installé.
Vérifiez `prisma/migrations` ou le journal Drizzle et les fichiers SQL dans
`drizzle` ou `migrations`. Un historique absent, une commande personnalisée,
un membre de monorepo, un push, un reset ou un appel non résolu exigent une
revue manuelle. Dans ce cas général, la commande préserve le SQL, `epsylon.yaml` et les fichiers
de verrouillage. Elle n’exécute aucun script du projet. Pour annuler,
rétablissez uniquement les scripts modifiés avant le déploiement.

Un cas conditionnel est pris en charge. Pour le script Drizzle reconnu
`tsx lib/db/migrate && next build`, examinez les deux changements proposés.
Si la tâche manque, approuvez d’abord `database.migrations` dans `epsylon.yaml`.
Relancez `epsylon fix --migrations` et utilisez le **nouvel** identifiant
pour approuver la modification de `package.json`. Le build reste bloqué
entre les deux validations. Si la tâche exacte existe déjà, seul le script
reste à valider. Pour annuler, restaurez les deux fichiers. Redemandez un
aperçu après tout changement de script, de tâche ou de SQL.

La tâche lance le fichier original `lib/db/migrate.ts` avec le `tsx` local
à la racine de l’application. Elle conserve le chargement dotenv, les
journaux, le contrôle de `POSTGRES_URL`, l’historique Drizzle dans
`lib/db/migrations` et le code d’échec. Sans URL, le script sort avec succès
sans prouver la moindre migration. Compose exige l’URL gérée avant le
démarrage. Un échec bloque le déploiement web.

Avec `--json`, `data.action: "manual"` et `data.reason` expliquent les refus.
Dans Umami, `SKIP_DB_CHECK` saute tous les contrôles et `SKIP_DB_MIGRATION`
saute uniquement la migration Prisma. Préservez la génération, les contrôles
de connexion et de version et le choix de l’URL directe. Les branches
inconnues, une tâche différente ou désactivée, un historique incomplet et
le `db push` de BoxyHQ restent bloqués. Consultez les
[essais isolés](spikes/reviewed-fixes-0.9.md).

Pour une séparation manuelle, remplacez `prisma migrate deploy && next build` par `next build`. Conservez
`prisma generate`. Les changements de schéma reconnus dans les scripts
d’installation ou de build bloquent `plan` et `deploy`. Consultez le chemin
du script dans l’avertissement ou dans `data.migrationRisks` avec
`init --json` ou `plan --json`. Un script conditionnel peut ignorer les
migrations et réussir quand même. Résolvez les références inconnues, puis
placez la commande vérifiée dans `database.migrations`. Faites-la échouer
si la connexion manque. Epsylon ne copie jamais automatiquement une commande
personnalisée. Vérifiez manuellement les imports dynamiques et les commandes
shell complexes.

Désactivez les déclencheurs Git existants avant de pousser le code. Lancez
`epsylon plan`, versionnez et poussez les fichiers générés, dont
`.epsylon/docker-compose.migrate.yml`, puis lancez `epsylon deploy --wait`.
Au premier déploiement et à chaque mise à jour, les migrations tournent dans
une application distincte sans domaine. Conservez `target.coolify.migrationUuid`.
Si Coolify masque l’URL interne d’une base existante, renseignez `DATABASE_URL`
dans cette application à la demande du CLI, puis réessayez. Gardez cette URL
hors du manifeste.

Epsylon désactive le déploiement Git automatique en configurant les deux
applications. Lancez un seul déploiement à la fois et gardez la branche
stable jusqu’à la fin. Même sans `--wait`, un échec bloque le déploiement
web. Consultez les journaux de migration dans Coolify avant de réessayer.
Prévoyez des changements rétrocompatibles, car l’ancienne version continue
à répondre et Epsylon n’annule pas les modifications SQL.

**Import de données** — Le dump complet de « Copy the data » contient déjà
le schéma. Avec `database.migrations: null`, lancez `plan`, versionnez et
poussez les fichiers, puis déployez pour créer une base vide. Gardez le trafic
sur l’ancien site. Restaurez le dump avec l’historique des migrations et
vérifiez-le. Réactivez les migrations et répétez ces étapes pour appliquer
les changements en attente. Voir [ADR-0013](adr/0013-database-migrations-and-build-secrets.md).

## Postgres

Vérifiez la source avec `SHOW server_version` avant le premier déploiement.
Choisissez pour `database.postgres.major` un entier de 15 à 19 au moins égal
à la version majeure de la source, puis lancez `epsylon plan`. Par exemple,
indiquez `major: 18` sous `database.postgres` pour une source Postgres 18.
La valeur par défaut est 16. Seules les images Alpine officielles sont prises
en charge. Les images personnalisées avec pgvector ou PostGIS sont exclues.

À partir de la version 18, vérifiez que Coolify monte `/var/lib/postgresql`.
Utilisez un nouveau volume Compose local si vous changez de version majeure.
Epsylon ne met jamais à niveau une base existante. Un écart bloque le
déploiement et apparaît sous `database-version` dans `status --drift`.
Vérifiez l’image de la base avant de corriger le manifeste.

`init` examine les fournisseurs Prisma, les dialectes Drizzle et les pilotes
de base de données. MySQL et SQLite déclenchent un avertissement et désactivent
Postgres géré. Une variable `DATABASE_URL` seule fait toujours supposer
Postgres. Si nécessaire, passez `database.postgres.detected` à `false`
et `database.migrations` à `null`.

Quand `init` a détecté Postgres, `deploy` tient une base Postgres Coolify
autonome à côté de l'application ([ADR-0011](adr/0011-postgres-standalone-database-and-backups.md)),
pour que Coolify puisse la sauvegarder et la restaurer.

- Le premier `deploy` la crée avant l'application : `<project.name>-postgres`,
  `postgres:16-alpine` par défaut, utilisateur et base `epsylon`, **non publique**, dans
  le même projet, environnement et serveur. Il enregistre son identifiant dans
  `target.coolify.databaseUuid`, en ajoutant la ligne après `applicationUuid`
  si le manifeste ne l'a pas. Une base créée avant l'échec d'une étape
  suivante est enregistrée aussi.
- `deploy` génère le mot de passe et verrouille les paramètres de connexion
  sur l’application. Il fournit `DATABASE_URL`, les paramètres de connexion
  connus `POSTGRES_*` et `PG*` et les alias détectés `DATABASE_URL_UNPOOLED`,
  `DIRECT_URL` et `DIRECT_DATABASE_URL`. Les URL de répliques restent distinctes.
- Lors d’une mise à jour, les alias manquants reprennent la connexion existante.
  Quand Coolify masque sa valeur, Compose utilise `DATABASE_URL` au démarrage.
  Si l’API masque aussi le fichier Compose déployé, `status --drift` ne peut
  vérifier que les noms explicites et peut encore signaler un alias absent.
  Avec Prisma Accelerate, suivez les étapes de `MIGRATION.md` pour rétablir
  une connexion directe avant de déployer.
- L'application rejoint le réseau Docker de la destination
  (`connect_to_docker_network`) et joint la base par son identifiant.
- Les déploiements suivants vérifient la base et n'y touchent pas. Ils
  s'arrêtent avec `DEPLOY_PREREQUISITE` si l'identifiant est introuvable, si
  la base est devenue publique, ou si `DATABASE_URL` manque sur l'application.
- Ce sont deux ressources Coolify : supprimer l'application garde la base et
  ses données. Coolify affiche le mot de passe sur la page de la base.
- `deploy --json` ajoute `data.database` (`uuid`, `action` : `created` ou
  `unchanged`) ; `status` affiche la base et son état.

### Sauvegardes

Avec un bloc `target.coolify.backup`, `deploy` tient aussi une sauvegarde
planifiée Coolify sur cette base. Créez d'abord le stockage S3 dans Coolify
(Storages) : Epsylon n'en crée jamais et ne voit jamais ses clés.

```yaml
target:
  coolify:
    backup:
      storage: scw-fr-par   # stockage S3 Coolify, par nom ou identifiant
      schedule: "0 3 * * *" # cinq champs, fuseau horaire du serveur Coolify
      retentionDays: 30     # durée de conservation des dumps dans S3
compliance:
  backup:
    destinationRegion: FR   # où se trouve le bucket ; doit être dans l'UE
```

- Avant tout appel, `deploy` s'arrête avec `DEPLOY_PREREQUISITE` si le
  planning n'a pas cinq champs, si `retentionDays` n'est pas supérieur à 0, si
  Postgres n'a pas été détecté, ou si `compliance.backup.destinationRegion`
  manque ou n'est pas dans l'UE. Avant toute écriture, il s'arrête si aucun
  stockage, ou plus d'un, porte ce nom ou cet identifiant, ou si Coolify le
  marque inutilisable.
- La sauvegarde appartient à Epsylon quand elle envoie vers ce stockage. Une
  fois le déploiement lancé, `deploy` la crée (`save_s3`,
  `disable_local_backup`, un dump de la base `epsylon`), met à jour son
  planning et sa rétention S3 s'ils diffèrent, et supprime une seconde
  sauvegarde vers le même stockage. Il ne la met jamais en pause ni ne la
  relance. Les sauvegardes vers d'autres stockages ne sont pas touchées.
- `deploy --json` ajoute `data.backup` (`uuid`, `storage`, `schedule`,
  `action`, `deleted`). `status` affiche la dernière exécution, avec la clé S3
  qu'utilise `MIGRATION.md` (« Restore a backup ») pour la restaurer.
- Le jeton n'a besoin d'aucun droit nouveau. Restaurer par l'API demande
  `deploy`.
- `check` : `backups-eu` passe avec la preuve `mixed` au lieu de `declared`,
  car `deploy` tient la sauvegarde et refuse une région hors UE. `check` reste
  hors ligne : il ne demande pas à Coolify si la sauvegarde a tourné.

**Les applications déployées avec Epsylon 0.3 ou avant** ont Postgres dans
leur fichier Compose, avec les données dans son volume. `deploy` s'arrête
dessus tant que les données ne sont pas déplacées : suivez « Move Postgres out
of the Compose file » dans `MIGRATION.md`, qui se termine par
`epsylon deploy --create-database`.

## Redis (`@vercel/kv`)

Quand `@vercel/kv` est détecté, ou que `KV_URL` figure dans
`environment.variables`, `plan` ajoute un service Valkey nommé `kv`
(`valkey/valkey:8-alpine`, compatible Redis) à `.epsylon/docker-compose.yml` :
aucun port publié, un mot de passe, les données dans le volume `kv-data`.
L'application reçoit `REDIS_URL` (et `KV_URL` si le manifeste l'a) sous la
forme `redis://default:${KV_PASSWORD}@kv:6379` ; le mot de passe reste une
interpolation Compose.

- `deploy` génère `KV_PASSWORD` une fois, quand l'application ne l'a pas, et
  le laisse dans Coolify. Définissez-le dans le shell seulement pour le
  choisir vous-même.
- `REDIS_URL` et `KV_URL` viennent du fichier Compose : une valeur dans le
  shell arrête `deploy`, et `--env-file` les écarte (le fichier contient l'URL
  d'Upstash).
- `@vercel/kv` utilise l'API REST d'Upstash, que Valkey n'a pas : le code passe
  à un client Redis. `MIGRATION.md` montre comment, et comment copier les clés.
- `database-not-public` et `data-volumes-identified` contrôlent le service `kv`
  comme une base.

## Stockage objet (`@vercel/blob`)

`@vercel/blob` garde les fichiers chez Vercel. Epsylon ne fait pas tourner de
stockage objet : déplacez les fichiers vers un bucket compatible S3 chez un
fournisseur de l'UE, que vous créez.

- `init` déclare `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_PUBLIC_URL`, et
  `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` comme secrets, tous facultatifs,
  ainsi que `compliance.objectStorage.region: null`. `deploy` envoie les
  valeurs définies, comme pour toute variable.
- Renseignez `compliance.objectStorage.region` avec la région du bucket
  (`FR`, `fr-par`, `eu-west-3`). `check` la rapporte sous
  `third-party-data-eu`, qui liste aussi `@vercel/blob` tant que le paquet est
  installé, et échoue pour une région hors UE.
- `MIGRATION.md` (« Object storage ») fait correspondre `put`, `del`, `list`
  et les URL publiques à l'API S3, donne un script de copie, et explique
  comment réécrire les URL stockées.

## `status`

`epsylon status` lit l'application enregistrée dans
`target.coolify.applicationUuid` et son déploiement le plus récent. Il ne lui
faut que `COOLIFY_TOKEN` et l'URL de Coolify (`COOLIFY_URL` ou
`target.coolify.apiUrl`), et il ne modifie rien.

```text
Coolify application svg06wty5jjopcsdtjactbcn.
Domains: https://app.example.com
Last deployment: gbobed72wcfngzg2l8lptaik (finished, 2026-12-07T14:20:00Z)
Cron /api/cron (0 5 * * *): enabled, last run success
```

Avec `--json`, `data` contient `applicationUuid`, `domains`, `lastDeployment`
(`deploymentUuid`, `status`, `createdAt`, ou `null` avant le premier
déploiement) et `crons` : les tâches planifiées d'Epsylon avec `enabled`,
`consecutiveFailures`, `disabledReason` et `lastRun`. Sans identifiant enregistré, la commande s'arrête avec
`DEPLOY_PREREQUISITE` ; une application que Coolify n'a plus donne
`DEPLOY_FAILED`.

### `status --probe` : le nom d'hôte est-il prêt ?

`--probe` vérifie un nom d'hôte avant et après la bascule DNS. Sans valeur, il
teste le premier domaine de l'application ; `--probe shop.example.com` en teste
un autre, par exemple le domaine de production encore chez Vercel.

```bash
epsylon status --probe shop.example.com
```

```text
Probe shop.example.com: ready.
  DNS: 203.0.113.7
  Server (Coolify server 203.0.113.7): 203.0.113.7
  Points to the server: yes
  GET / (expected 2xx/3xx)
  HTTPS: HTTP 200
  Certificate: valid, issued by Let's Encrypt R11, expires 2027-03-01T00:00:00.000Z
```

- **DNS** : chaque enregistrement A et AAAA du nom d'hôte doit être une adresse
  du serveur. Un enregistrement restant (souvent un AAAA qui pointe encore vers
  Vercel) le rend « not ready ».
- **Serveur** : l'adresse que Coolify donne pour le serveur de l'application.
  Pour la machine de Coolify elle-même (`host.docker.internal`), la sonde
  utilise l'hôte de `COOLIFY_URL` et l'indique.
- **HTTPS** : par défaut, `GET /`, sans suivre les redirections, doit répondre 2xx ou 3xx
  avec un certificat valable pour ce nom d'hôte. Tant que le DNS ne pointe pas
  vers le serveur, le proxy de Coolify ne peut pas obtenir de certificat.

La sonde lit le DNS et HTTPS ; elle ne modifie jamais un enregistrement DNS.
Si le nom d'hôte n'est pas prêt, la commande sort en erreur 1 avec
`PROBE_FAILED` et les raisons. Avec `--json`, `data.probe` contient `hostname`,
`addresses`, `server` (`host`, `source`, `addresses`), `pointsToServer`,
`https` (`status` et `certificate` : `issuer`, `validTo`, `valid`, `error` ;
ou `error`) et `ok`.

Pour vérifier une lecture en base, choisissez une route publique qui renvoie
un code d’erreur si la requête échoue. La sonde vérifie le code HTTP.

```bash
epsylon status --probe --probe-path /api/health/readiness --expect-status 200,204 --json
```

Les deux options nécessitent `--probe`. Cet exemple utilise le premier
domaine de l’application. Pour en choisir un autre, passez
`--probe shop.example.com`. Le chemin commence par une seule barre oblique
et comporte au plus 2 048 caractères. Utilisez des lettres ASCII, des
chiffres, `-`, `_`, `.`, `~` et une seule barre oblique entre les segments.
Les segments `.` et `..`, les URL, les séquences d’échappement, les
paramètres de requête et les fragments sont refusés. Choisissez un chemin
public sans secret, car il figure dans le résultat.

`--expect-status` remplace la règle par défaut par une liste de codes de
200 à 599 séparés par des virgules. Dans cet exemple, un code 307 entraîne
un échec. Utilisez `200,307` pour accepter cette redirection. La sonde ne
la suit jamais. La requête HTTPS est limitée à dix secondes. Les contrôles
du DNS, du serveur et du certificat restent actifs.

Dans le JSON, `data.probe.path` et `expectedStatuses` indiquent le chemin
et les codes acceptés (un tableau ou `"2xx/3xx"` par défaut).
`https.status` donne le code reçu, le cas échéant. `failureReason` vaut
`null` en cas de succès. Une erreur de requête figure dans `https.error`.
La sonde omet les en-têtes et le corps de la réponse. Une option invalide
entraîne une sortie 1 avec `DEPLOY_PREREQUISITE`.

### `status --drift` : Coolify correspond-il encore au manifeste ?

```bash
epsylon status --drift          # liste les écarts, code de sortie 0
epsylon status --drift --strict # code 1 avec DRIFT_DETECTED s'il y en a
```

La commande lit l'application, ses variables, ses tâches planifiées, sa base
et sa sauvegarde, et ne modifie rien. Elle signale :

- les variables obligatoires d'`epsylon.yaml`, et celles que pose `deploy`
  (`DATABASE_URL`…, `KV_PASSWORD`), absentes de l'application. Les noms
  seulement : les valeurs ne sont jamais reprises dans le rapport. Les
  variables ajoutées dans Coolify ne sont pas signalées, car Coolify ajoute les
  siennes ;
- `COOLIFY_DOMAIN` non rattaché, et les autres domaines rattachés dans
  Coolify. Sans `COOLIFY_DOMAIN` dans l'environnement, les domaines sont
  ignorés et le rapport le dit ;
- les tâches cron manquantes, avec un autre planning ou conteneur, sans cron
  dans `vercel.crons`, ou désactivées ;
- la base absente ou publique, et la sauvegarde absente, modifiée ou
  désactivée.

`--json` les place dans `data.drift` (`items` : `kind`, `item`, `detail` ;
`skipped`). Un `deploy` ultérieur corrige la plupart des écarts ; une tâche ou
une sauvegarde désactivée le reste jusqu'à ce que vous la relanciez dans
Coolify. `--strict` sert en CI, après la bascule.

## Bascule de la production

`MIGRATION.md` se termine par une checklist « Cutover » construite à partir du
manifeste. Epsylon ne modifie jamais le DNS ; ces étapes sont les vôtres :

1. Remplacez les services bloquants, s'il y en a.
2. Baissez le TTL DNS des enregistrements de production à 300 s, la veille.
3. Déployez sur un nom d'hôte de test
   (`COOLIFY_DOMAIN=app.<ip-avec-tirets>.sslip.io`), puis lancez
   `epsylon deploy --wait` et `epsylon status --probe`. S'il y a des crons, les
   tâches Coolify démarrent tout de suite : mettez en pause celles qui ont des
   effets de bord jusqu'à la bascule.
4. S'il y a du routage dans `vercel.json`, importez
   `.epsylon/vercel-routing.mjs` dans `next.config` et essayez-le.
5. Avec Postgres, gelez les écritures sur Vercel et suivez « Copy the data ».
6. Lancez `epsylon deploy` avec `COOLIFY_DOMAIN` réglé sur le nom d'hôte de
   production, sans `--wait` : il ne peut pas répondre depuis Coolify avant le
   changement de DNS.
7. Faites pointer le nom d'hôte vers le serveur (`A`, et `AAAA` si le serveur a
   de l'IPv6) et supprimez les enregistrements Vercel.
8. Lancez `epsylon status --probe <nom de production>` jusqu'à obtenir `ready`.
9. Supprimez les crons Vercel et réactivez les tâches Coolify mises en pause.
10. Gardez Vercel en marche jusqu'à ce que l'ancien TTL soit écoulé deux fois,
    puis retirez-y le domaine ; remontez le TTL.

Pour revenir en arrière, refaites pointer le DNS vers Vercel. Avec Postgres,
les données écrites sur Coolify après la bascule doivent être recopiées.

## `check --strict` en CI

Par défaut, `check` sort avec le code 0 quand chaque règle est `pass`,
`not_applicable` ou `unverifiable`. Une règle reste `unverifiable` quand la
preuve dont elle a besoin manque, ce qui est courant avant de remplir
`compliance.*`.

`epsylon check --strict` est la forme pour la CI. Un résultat `unverifiable`
sur une règle de gravité `error` fait échouer la commande (code 1, statut JSON
`error`). Le résultat de la règle reste `unverifiable` et les compteurs ne
changent pas. Avec `--json`, `data.strict` vaut `true`.

```bash
epsylon check --strict --json
```

À utiliser dans un pipeline de release, pour qu'une région d'hébergement non
déclarée, ou un autre manque de gravité `error`, ne passe pas pour un build
vert. Un workflow GitHub Actions à copier est dans
[ci/github-actions.md](ci/github-actions.md) (en anglais).

## Ce que ce guide ne couvre pas

La modification des enregistrements DNS (voir « Bascule de la production »
pour les étapes) et une source GitHub App sont hors de ce parcours. Epsylon ne copie pas non plus les données de la base : si Postgres est
détecté, `MIGRATION.md` (« Copy the data ») donne les étapes `pg_dump` et
d'import et un contrôle du nombre de lignes à faire vous-même. Le TLS est assuré par le proxy de Coolify,
qui termine `https://` pour `COOLIFY_DOMAIN`. Epsylon ne met pas ce proxy en
place.
