# Mise à niveau vers Epsylon 0.9

[English](upgrade-0.9.md) · Français

Sauvegardez en privé votre `epsylon.yaml` de schéma v1. Travaillez dans le
dossier de l’application, y compris pour un membre de workspace comme
`apps/web`. Conservez la cible et ses identifiants. Une initialisation
forcée les efface.

## Matrice de compatibilité

Les 14 cas ont réussi avec **des API Coolify et Dokploy, un DNS et des
réponses HTTPS simulés**. Les [dix cas historiques](upgrade-0.8.fr.md)
sont conservés. Les quatre nouveaux cas utilisent des [manifestes enregistrés](../../test/fixtures/upgrades/)
avec `v0.8.0` sur le [workspace pnpm](../../test/e2e/pnpm-turbo/), complétés
par des identifiants fictifs et des réglages manuels. Chaque manifeste
distant sert aux modes auto-hébergé distant et Cloud.

| Projet enregistré | Cibles simulées | Cas | Mise à jour attendue |
| --- | --- | --- | --- |
| 0.5, PostgreSQL 16 par défaut | Coolify, Dokploy local | 2 | Ajout de pnpm 9.15.0. La configuration standalone reste à vérifier. |
| 0.6, Prisma, PostgreSQL 17 | Coolify, Dokploy local | 2 | Conservation du service de migration et du secret de build. |
| Workspace 0.6, PostgreSQL 18 | Coolify, Dokploy local | 2 | Ajout de `packages/database` à `stack.prismaGenerators`. Conservation de `migrations: null`. |
| Workspace 0.7, PostgreSQL 18 | Coolify, Dokploy local et distant, Dokploy Cloud | 4 | Conservation de la commande de migration filtrée, des identifiants et du placement. |
| Workspace 0.8, PostgreSQL 18 | Coolify | 1 | Conservation du service de migration et du stockage S3 avec rétention de 30 jours. |
| Workspace 0.8, PostgreSQL 18 | Dokploy local | 1 | Conservation des valeurs `null` explicites de `serverId`, `migrations` et `migrationId`. |
| Workspace 0.8, PostgreSQL 18 | Dokploy distant, Dokploy Cloud | 2 | Conservation du serveur choisi, du service de migration et de la destination avec sept sauvegardes. |

Les quatre cas 0.8 conservent un argument public, un secret de build, une
variable facultative à l’exécution, la version de Node.js et la tâche cron.
L’hébergeur simulé indique que la tâche et la sauvegarde sont en pause.
Les tests vérifient le maintien de la pause, des identifiants et des
réglages. L’état de pause est enregistré chez l’hébergeur.

## Étapes

```sh
epsylon doctor --json
epsylon fix --json
epsylon fix --migrations --json
epsylon fix --build-inputs --json
epsylon fix --lockfile --json
epsylon init --update --dry-run --json
# Vérifiez les changements et les entrées conservées avant toute écriture.
epsylon init --update --json
epsylon init --update --dry-run --json
epsylon plan --json
epsylon deploy --dry-run --json
epsylon status --json
```

1. Consultez le [diagnostic de préparation](../deploy.fr.md#préparation-au-déploiement)
   et les aperçus de correction. Seul `--apply` avec l’identifiant
   correspondant autorise une modification des sources. Vérifiez le service
   de migration et l’historique SQL avant de séparer une migration d’un
   script d’installation ou de compilation.
2. Comparez la version majeure de la base, les générateurs, la commande de
   migration, les options des variables, les tâches et les identifiants avec
   votre copie. Une seconde mise à jour doit donner une liste `changes` vide.
   L’ordre des variables reste intact si les noms ne changent pas. En
   l’absence de `vercel.json` lisible, vérifiez manuellement la tâche conservée.
3. Régénérez et relisez les fichiers Docker même si le manifeste est identique.
   Vérifiez [l’image locale](../deploy.fr.md#image-locale) avec des valeurs
   de test. Pour l’aperçu authentifié et le statut, fournissez les identifiants
   de l’hébergeur en privé. Arrêtez-vous en cas de création, suppression,
   changement de serveur ou modification de tâche inattendus. Avant de
   reprendre une tâche en pause, vérifiez son historique réel et les objets
   dans le stockage.
4. Après le déploiement, utilisez `epsylon status --probe --probe-path /api/health --expect-status 204`
   uniquement si la route doit renvoyer 204. Une ancienne version peut encore
   répondre. Vérifiez séparément la révision déployée et la base.

## Options à examiner séparément

- Vérifiez chaque secret avec `epsylon fix --build-input NOM`. Seule
  l’option `--apply` avec l’identifiant relu active cet accès dans le manifeste.
  Fournissez la valeur en privé à chaque build qui l’exige.
- La [réparation du lockfile npm](../deploy.fr.md#réparation-du-lockfile-npm)
  exige `--resolve --allow-network`, puis `--apply ID --allow-network`.
  Préchargez l’image Docker de confiance. Les workspaces et les lockfiles
  concurrents restent à traiter manuellement.
- Pour SWC et Prisma, examinez le [proxy autorisé](../deploy.fr.md#proxy-de-téléchargement-autorisé)
  avant de lancer `build --artifact-proxy`. Cette option ne modifie pas
  le réseau des builds distants.

## Vérification et limites

Le [test](../../test/manifest-upgrade.ts) compare les fichiers applicatifs,
répète les mises à jour et les plans et contrôle les champs JSON v1 existants
et les codes de sortie. L’aperçu et le statut font uniquement des lectures.
Des déploiements simulés distincts vérifient la réutilisation des identifiants
avant et après mise à jour. Un schéma futur entraîne un code 1 sans écriture
dans le projet ni appel à un hébergeur.

```sh
pnpm exec vitest run --dir test deploy-database deploy-dokploy -t 'before and after init'
```

Cette matrice ne lance aucun déploiement réel, n’exécute aucun SQL et ne
vérifie ni les planifications réelles ni la restauration des sauvegardes.
La mise à niveau de la CLI ne déplace aucune donnée et ne change aucun serveur.
