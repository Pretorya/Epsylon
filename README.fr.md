# Epsylon

[English](README.md) · Français

Migrer une application Next.js hébergée sur Vercel vers une infrastructure
européenne souveraine avec [Coolify](https://coolify.io) ou un
[Dokploy](https://dokploy.com) auto-hébergé, avec des contrôles
techniques liés au RGPD.

Installation : `npm install -g epsylon` (Node.js 24 ou plus). Le parcours
Coolify complet, avec les variables d'environnement et
`target.coolify.applicationUuid`, est dans
[docs/deploy.fr.md](docs/deploy.fr.md). Pour Dokploy, lancez
`epsylon init --target dokploy` et suivez
[docs/deploy-dokploy.fr.md](docs/deploy-dokploy.fr.md) ; il faut Epsylon 0.5.

## Commandes

Pour lancer `check` sur chaque pull request, copiez le workflow de
[docs/ci/github-actions.md](docs/ci/github-actions.md) (en anglais).

| Commande         | Ce qu'elle fait                                                                   |
| ---------------- | --------------------------------------------------------------------------------- |
| `epsylon init`   | Analyse votre dépôt et écrit `epsylon.yaml`                                       |
| `epsylon plan`   | Génère un `Dockerfile`, un `docker-compose.yml` et un runbook de migration        |
| `epsylon check`  | Lance des contrôles de conformité techniques (région, secrets, TLS, sauvegardes…) |
| `epsylon deploy` | Crée ou met à jour l'application ; `--wait` attend qu'elle soit en ligne          |
| `epsylon status` | Affiche l'application, ses domaines et son dernier déploiement                    |

Chaque commande accepte `--json` pour la CI ou d'autres outils. Dans un pipeline
de release, lancez `epsylon check --strict` pour qu'une règle de gravité `error`
non vérifiable fasse échouer le build. Ajoutez `--report` pour écrire aussi
`.epsylon/COMPLIANCE.md`, un résumé Markdown de chaque règle à transmettre à la
personne qui suit la protection des données. Voir
[docs/deploy.fr.md](docs/deploy.fr.md).

`epsylon check` aide à repérer des manques techniques. Il ne certifie pas la
conformité au RGPD.

## Développement

La documentation pour contribuer est en anglais : [README.md](README.md#development)
et [CONTRIBUTING.md](CONTRIBUTING.md). L'architecture de référence est dans
[`docs/adr/`](docs/adr) (en anglais).

## Licence

[Apache 2.0](LICENSE)
