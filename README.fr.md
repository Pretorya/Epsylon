# Epsylon

[English](README.md) · Français

Migrer une application Next.js hébergée sur Vercel vers une infrastructure
européenne souveraine avec [Coolify](https://coolify.io) ou
[Dokploy](https://dokploy.com), avec des contrôles techniques liés au RGPD.
Déployez en local avec Dokploy auto-hébergé ou choisissez un
[serveur existant](docs/deploy-dokploy.fr.md) sur Dokploy auto-hébergé
ou Dokploy Cloud.

Installez [Epsylon 0.9.0](docs/release/0.9.0.md) avec
`npm install -g epsylon@0.9.0` sur Node.js 24 ou plus.
Lancez `epsylon doctor` avant de générer les fichiers.
Pour prévisualiser les changements, `epsylon deploy --dry-run` interroge
l’hébergeur en lecture seule avec vos identifiants. Le parcours
Coolify complet, avec les variables d'environnement et
`target.coolify.applicationUuid`, est dans
[docs/deploy.fr.md](docs/deploy.fr.md). Pour Dokploy, lancez
`epsylon init --target dokploy` et suivez
[docs/deploy-dokploy.fr.md](docs/deploy-dokploy.fr.md).

## Commandes

Pour lancer `check` sur chaque pull request, copiez le workflow de
[docs/ci/github-actions.md](docs/ci/github-actions.md) (en anglais).

| Commande         | Ce qu'elle fait                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `epsylon doctor` | Vérifie les outils et la compatibilité du projet sans écrire de fichier                                        |
| `epsylon fix`    | Propose des corrections pour Next.js, les migrations, les variables de build et le lockfile npm                |
| `epsylon init`   | Analyse votre dépôt et écrit `epsylon.yaml`                                                                    |
| `epsylon plan`   | Génère un `Dockerfile`, un `docker-compose.yml` et un runbook de migration                                     |
| `epsylon check`  | Lance des contrôles de conformité techniques (région, secrets, TLS, sauvegardes…)                              |
| `epsylon build`  | [Construisez l’image en local](docs/deploy.fr.md#image-locale) et testez son démarrage avec `--smoke`.         |
| `epsylon deploy` | Prévisualisez les changements avec `--dry-run`. En déploiement réel, `--wait` aide à diagnostiquer les échecs. |
| `epsylon status` | Affiche l'application, ses domaines et son dernier déploiement                                                 |

Essayez [`epsylon build --auto`](docs/deploy.fr.md#compilation-automatique-expérimentale)
pour activer le mode standalone dans une copie temporaire. Cette option
expérimentale conserve l’image locale en cas de succès et supprime la
copie. Les déploiements suivants utilisent votre révision Git. Pour garder
la modification, examinez le diff de `epsylon fix`, appliquez-le avec
`epsylon fix --apply <preview-id>` et régénérez le plan.

Chaque commande accepte `--json` pour la CI ou d'autres outils. Dans un pipeline
de release, lancez `epsylon check --strict` pour qu'une règle de gravité `error`
non vérifiable fasse échouer le build. Ajoutez `--report` pour écrire aussi
`.epsylon/COMPLIANCE.md`, un résumé Markdown de chaque règle à transmettre à la
personne qui suit la protection des données. Voir
[docs/deploy.fr.md](docs/deploy.fr.md).

`epsylon check` aide à repérer des manques techniques. Il ne certifie pas la
conformité au RGPD.

## Diagnostic local

En 0.9, `epsylon doctor` regroupe les blocages, avertissements et contrôles
restants avant déploiement. Passez [le résultat du test local](docs/deploy.fr.md#préparation-au-déploiement)
à `--build-result` pour vérifier la compilation et le démarrage.
`epsylon check` évalue séparément les règles techniques de conformité.

Lancez `epsylon doctor` avant `init` ou `epsylon doctor --cwd apps/web --json`
depuis la racine d’un monorepo. Le code de sortie
vaut 1 en cas d’erreur bloquante et 0 si le rapport ne contient que des
succès, des avertissements ou des contrôles ignorés.
Voir [comment lire le rapport](docs/deploy.fr.md#diagnostic-local).

Utilisez `epsylon doctor --build-log ./build.log`
pour [diagnostiquer les téléchargements de SWC et de Prisma](docs/deploy.fr.md#téléchargements-de-swc-et-de-prisma-en-réseau-restreint)
à partir d’un journal local privé.
Utilisez [`epsylon fix --lockfile`](docs/deploy.fr.md#réparation-du-lockfile-npm)
pour un lockfile npm obsolète dans une application autonome. En réseau
restreint, vérifiez les [prérequis de `--artifact-proxy`](docs/deploy.fr.md#proxy-de-téléchargement-autorisé).

Lancez `epsylon fix` depuis le dossier de
l’application. [Examinez les changements](docs/deploy.fr.md#mode-standalone-de-nextjs)
avant d’y lancer `epsylon fix --apply PREVIEW_ID`. Seule la configuration
Next.js sélectionnée peut changer dans ce mode. Après `init`, examinez
séparément la [proposition de `epsylon fix --migrations`](docs/deploy.fr.md#migrations-du-schéma)
pour la tâche et les scripts de build. Examinez chaque accès privé avec
[`epsylon fix --build-inputs`](docs/deploy.fr.md#variables-serveur-pendant-le-build).
L’ancienne commande `epsylon init --fix-next` reste disponible pour la configuration Next.js.

Lors de la mise à niveau, conservez vos identifiants de services et vérifiez
le résultat de `epsylon init --update --dry-run`. Une migration dans un
script d’installation ou de build peut désormais bloquer `plan`. Consultez
les [étapes de mise à niveau](docs/release/upgrade-0.9.fr.md)
avant de déployer.

## Tester avant de déployer

Après `epsylon init` et `epsylon plan`, vérifiez les scripts et fournissez
uniquement des valeurs de test. Avec Docker local, adaptez la sonde à
une route publique de votre application. Enregistrez le résultat hors du
dépôt pour que `doctor` puisse le relire.

```sh
result=$(mktemp)
epsylon build --smoke --probe-path /api/health --expect-status 200 --json > "$result"
epsylon doctor --build-result "$result" --json
```

Avec PostgreSQL géré, le test crée une base vide et exécute la migration
prévue. Retirez les variables de connexion externes avant le test. Le CLI
supprime ensuite les ressources temporaires. Une réponse HTTP réussie
ne suffit pas à valider les données ni le déploiement distant.

Pour le déploiement distant, choisissez une route publique qui lit la base et renvoie une
erreur si les données attendues manquent. Adaptez ce contrôle facultatif
à votre application. Une redirection vers une page de connexion échoue
si vous exigez un code 200.

```sh
epsylon deploy --wait --probe --probe-path /api/health --expect-status 200
epsylon status --probe --probe-path /api/health --expect-status 200
```

## Espaces de travail pnpm

Lancez `epsylon init` à la racine pour lister les applications Next.js.
Choisissez-en une avec `epsylon init --cwd apps/web`. Lancez les commandes
suivantes dans `apps/web`, où Epsylon écrit `epsylon.yaml` et `.epsylon/`.
Versionnez le fichier `pnpm-lock.yaml` à la racine. Dans la configuration
Next.js de l'application, ajoutez `output: "standalone"` et indiquez le chemin
absolu de la racine de l'espace de travail dans `outputFileTracingRoot`.
Voir [la construction des images](docs/adr/0014-pnpm-workspaces.md).

Si vous utilisez `vercel.ts`, vérifiez manuellement les tâches cron, les
redirections, les en-têtes et les réécritures dans le manifeste. Epsylon
n'exécute jamais cette configuration.

## Développement

La documentation pour contribuer est en anglais : [README.md](README.md#development)
et [CONTRIBUTING.md](CONTRIBUTING.md). L'architecture de référence est dans
[`docs/adr/`](docs/adr) (en anglais).

## Licence

[Apache 2.0](LICENSE)
