# Passer à Epsylon 0.8

[English](upgrade-0.8.md) · Français

Gardez votre `epsylon.yaml` de schéma v1 et sauvegardez-le en lieu sûr.
Lancez le nouveau CLI dans le dossier de l’application, y compris pour un
membre de workspace comme `apps/web`. Utilisez `init --update`. Une
initialisation forcée supprime les identifiants de ressources enregistrés.

## Matrice de compatibilité

Les dix cas ont réussi avec des API isolées et des simulations DNS et HTTPS.
Le même manifeste distant a servi pour les deux modes Dokploy. Ces tests
couvrent le comportement du CLI. Le [journal de la 0.8](../dogfood/0.8-runbook.md)
suit les déploiements réels.

| Manifeste enregistré | Hébergeurs testés | Changement attendu avec `init --update` |
| --- | --- | --- |
| 0.5, Postgres 16 par défaut | Coolify, Dokploy local | Ajout de pnpm 9.15.0. L’absence de sortie standalone reste un avertissement. |
| 0.6, Postgres 17, Prisma | Coolify, Dokploy local | Aucun. Le service de migration et le secret de build sont conservés. |
| 0.6, workspace pnpm, Postgres 18 | Coolify, Dokploy local | Ajout de `packages/database` dans `stack.prismaGenerators`. Le choix explicite `migrations: null` reste respecté. |
| 0.7, workspace pnpm, Postgres 18 | Coolify, Dokploy local, Dokploy auto-hébergé avec serveur distant, Dokploy Cloud | Aucun. La commande pnpm filtrée, le générateur, le réglage du secret de build et le serveur sont conservés. |

## Procédure

```sh
epsylon doctor --json
epsylon init --update --dry-run --json
# Vérifiez les changements et les entrées conservées avant écriture.
epsylon init --update --json
epsylon plan --json
epsylon deploy --dry-run --json
epsylon status --json
```

1. Corrigez les erreurs et examinez les avertissements. Dans un workspace,
   vérifiez le fichier de verrouillage à la racine et les nouvelles étapes
   de génération Prisma. Gardez la version majeure de Postgres, la commande
   de migration, les options des variables et la région d’hébergement.
   Une seconde mise à jour doit donner `updated: false` et `changes: []`.
2. Relisez les fichiers générés et les avertissements de migration avant
   de les publier sur la branche Git de déploiement. Une migration dans un
   script de paquet peut bloquer `plan`. Déplacez-la dans une tâche dédiée
   après examen et contrôlez son historique.
3. L’aperçu du déploiement et `status` exigent des accès à l’hébergeur.
   Fournissez les variables de build requises en privé. Vérifiez les
   identifiants de l’application, de la base et du service de migration.
   Gardez `target.dokploy.serverId` absent en local et inchangé sur serveur
   distant ou Cloud. Arrêtez-vous en cas de serveur différent ou de création
   imprévue. Modifier un identifiant ne déplace aucune donnée.
4. Les modifications de configuration et les sondes personnalisées sont
   facultatives. Examinez `epsylon init --fix-next` puis utilisez
   `--fix-next --apply <preview-id>` uniquement si le diff vous convient.
   La mise à jour ordinaire laisse la configuration Next.js intacte.
   Après déploiement, adaptez `epsylon status --probe --probe-path
   /api/health --expect-status 204` à votre route et au code attendu.
   Activez le contrôle au déploiement avec `deploy --wait --probe`.

## Vérifications automatiques

Les [manifestes de test](../../test/fixtures/upgrades/) contiennent des
identifiants fictifs et des hôtes réservés. Les exemples 0.7 proviennent
de l’initialisation du [workspace](../../test/e2e/pnpm-turbo/) avec
`v0.7.0`, complétée par des réglages utilisateur. Le [test](../../test/manifest-upgrade.ts)
vérifie le JSON v1, le code de sortie 0, les aperçus et la consultation
en lecture seule, la stabilité de `plan` et la réutilisation des ressources
avant et après mise à jour. Pour un schéma v2, la mise à jour et l’aperçu du
déploiement renvoient `MANIFEST_INVALID` et le code 1 sans écriture ni appel
à l’hébergeur.

```sh
pnpm exec vitest run --dir test deploy-database deploy-dokploy -t 'before and after init'
```
