# Mascotte ↔ agents par carte : maquette

Lecture seule du code actuel. **[Fait]** = vérifié dans le code. **[Piste]** = idée, pas implémentée.

## 1. Le schéma (lisible sur iPhone)

```
 👤 UTILISATEUR (iPhone / web)
   │  parle            ▲ lit le tableau,
   ▼                   │ commentaires, preuves
 🐾 MASCOTTE (Maestro) │
   conversation        │
   projet ou carte     │
   │                   │
   │ outils MCP        │
   │ cloudcli-kanban   │
   ▼                   │
 ┌───────────────────────────┐
 │ 📋 TABLEAU (base SQLite)  │
 │ colonnes · agent_status   │
 │ commentaires · fichiers   │
 └──────┬─────────────┬──────┘
        │             │
  « À faire »     « En cours »
  (todo)          (in_progress)
        │             │
        ▼             │
 🤖 PILOTE AUTO       │
 1 carte à la fois    │
        │             │ tout de suite,
        │             │ en parallèle
        │             │ (max 4 par défaut,
        │             │  réglable 1–20)
        └──────┬──────┘
               ▼
 ⚙️ AGENT DE LA CARTE
 sa propre conversation,
 sans validation d'outils
   │ lit : description,
   │ commentaires en attente
   │ écrit : code, commit,
   │ kanban_comment (+ captures)
   ▼
 fin de run → 🧪 « Test IA »
 (même conversation, vérifie
  et corrige) → ✅ « À tester »
        │
        └──► retour à l'utilisateur
```

## 2. Qui déclenche qui

| Départ | Qui le provoque | Ce qui se passe | Limite |
|---|---|---|---|
| **« À faire »** | la mascotte (`kanban_update_card` → `todo`), l'utilisateur, ou une planification `scheduledAt` | le pilote automatique prend les cartes **une par une**, dans l'ordre des positions | 1 carte de la file à la fois |
| **« En cours »** | la mascotte (« lance-la maintenant »), l'utilisateur, ou planification avec `scheduledColumn: in_progress` | l'agent part **aussitôt**, en parallèle des autres | refusé avec message clair si le maximum du projet est atteint |
| Reprise | `kanban_run_card` (après confirmation de l'utilisateur) | relance l'agent dans la conversation existante, commentaires en attente inclus | refus si un agent travaille déjà |
| Arrêt | `kanban_stop_card` (après confirmation) | l'agent s'arrête, la carte reste avec sa conversation | |

Sans pilote automatique, « À faire » attend : la mascotte doit alors aussi appeler `kanban_run_card`. Elle le sait, car son prompt est reconstruit à chaque tour avec l'état du tableau.

## 3. Où vivent les conversations

- **Mascotte** : une conversation par `(utilisateur, projet, carte ou aucune, fournisseur)`. Il y en a donc une au niveau du projet et une par carte, quand on parle à la mascotte depuis la carte. Elle a son modèle propre. Elle peut lire le projet (Read/Glob/Grep) et utiliser les 7 outils `kanban_*` sans demander. Elle n'écrit pas de code.
- **Agent de carte** : une conversation propre à la carte, liée à elle. Les relances la réutilisent, sauf si on change de fournisseur ou si `newSession` est demandé. L'agent utilise le modèle de la carte et tourne sans validation d'outils. Il trouve son tableau parce que son serveur MCP démarre dans le dossier du projet.
- **Les deux conversations ne se parlent jamais directement.** Tout passe par le tableau.

## 4. Ce que chacun lit et écrit

| Acteur | Lit | Écrit |
|---|---|---|
| Mascotte | `kanban_list_cards`, `kanban_get_card` (description, commentaires, fichiers, conversations liées), état du tableau injecté dans son prompt | cartes, colonne, planification, commentaires, lancement/arrêt |
| Pilote automatique | colonnes, `agent_status`, positions | démarre l'agent suivant |
| Agent de carte | sa description, ses commentaires en attente, ses pièces jointes | code, commit/push, `kanban_comment` avec captures |
| Exécuteur (serveur) | le résultat de la session (erreur, limite d'usage) | colonne, `agent_status`, commentaire de fin = dernier message de l'agent |
| Utilisateur | tableau, commentaires, captures, médias | commentaires, déplacement vers « Terminé » |

## 5. Retour des statuts

`agent_status` : `idle` → `running` → fin de run ; `queued`, `blocked`, `failed` selon les cas.

- **Succès** : « En cours » → `ai_test` (« Test IA »). Le dernier message de l'agent devient un commentaire de la carte. Un run de vérification démarre dans la même conversation. Une fois fini, la carte passe en `review` (« À tester »).
- **Commentaire pendant le travail** : l'agent est relancé tout de suite dans la même conversation pour y répondre.
- **Échec** : la carte revient dans sa colonne précédente, `failed`, avec un commentaire « Échec de l'agent : … ».
- **Limite d'usage du fournisseur** : la carte devient `blocked`, tout le tableau se met en pause jusqu'à la réinitialisation, puis reprend. Les agents déjà lancés ne sont pas coupés.
- **Preuves** : captures jointes par l'agent via `kanban_comment`. **Validation** : c'est l'humain qui passe « À tester » en « Terminé ». Aucun outil ne permet à un agent de la demander.

## 6. Exemple de trajet

> « Maestro, ajoute un mode sombre et lance-le maintenant. »

1. L'utilisateur écrit à la mascotte (conversation du projet).
2. La mascotte lit le tableau (`kanban_list_cards`) pour éviter un doublon, puis crée la carte (`kanban_create_card`).
3. « Maintenant » donne `kanban_update_card` en `in_progress`. L'agent part aussitôt, en parallèle des autres. Le tableau signale 4 agents déjà actifs si la limite est atteinte, et la mascotte le dit.
4. L'agent travaille dans sa conversation de carte : code, captures via `kanban_comment`, commit, push.
5. Fin du run : « Test IA » puis « À tester », avec son résumé en commentaire.
6. L'utilisateur voit le résultat sur le tableau ou en demandant à la mascotte « où en est la carte ? » (elle relit la carte). Il teste, puis passe la carte en « Terminé », ou commente pour relancer l'agent.

Variante « fais-la » (sans « maintenant ») : la carte va en `todo` et le pilote automatique la prend quand c'est son tour.

## 7. Pistes (non implémentées)

- **[Piste]** Notifier la mascotte, ou l'utilisateur par push, à la fin d'une carte. Aujourd'hui, la mascotte ne voit les résultats que quand on lui demande ou via le résumé d'accueil.
- **[Piste]** Un outil « demande de validation » pour un agent bloqué sur une question, qui renverrait la question dans la conversation de la mascotte au lieu de la laisser dans un commentaire.
- **[Piste]** Afficher sur le tableau le quota « n agents sur max » avant de lancer, pour éviter le refus.

## Sources

- `server/modules/mascot/services/mascot.service.ts` : persona, outils autorisés, sessions par portée.
- `server/modules/kanban/kanban-mcp.ts`, `services/kanban-mcp.service.ts` : outils MCP.
- `server/modules/kanban/services/kanban-agent.service.ts` : `startRun`, `pump`, `settle`, `assertParallelCapacity`, pilote automatique.
