# Tests et mémoire d’un projet

Dans le tableau Kanban web, ouvrir **Tests et mémoire**, activer ou désactiver **Test IA**, puis choisir **Accompagné** ou **Par lot** et cliquer sur **Enregistrer**. Pour modifier les consignes ou une leçon, ouvrir **Règles et leçons** et éditer le JSON. Les deux vues partagent le même brouillon. L’écriture remplace atomiquement `.maestro.json` à la racine du dépôt. En cas de conflit, conserver son brouillon ailleurs avant de recharger. Ajouter ce fichier à Git et relire le diff avant de le partager. Maestro ne fait aucun commit automatique de la mémoire.

Sans fichier, Test IA reste actif et la revue manuelle habituelle reste disponible. Chaque clé est facultative. Voici les valeurs par défaut.

```json
{
  "aiTest": true,
  "mode": "guided",
  "rules": [],
  "lessons": []
}
```

- `aiTest` commande la vérification autonome entre En cours et À tester. Avec `false`, un travail terminé avec succès arrive directement dans À tester.
- `guided` permet de sélectionner une carte, lancer **Guider le test**, suivre l’étape proposée et envoyer un retour. Chaque échange relit les commentaires de la carte. Sans retour de votre part, une réussite automatique reste à vérifier.
- `batch` permet de cocher jusqu’à 20 cartes d’un projet. Sélectionner des cartes testables sur le même état du dépôt. Un agent unique, celui de la première carte sélectionnée, exécute les contrôles communs puis rend une preuve et une suite par carte. Les résultats restent dans les commentaires. Un résultat manquant ou ambigu invalide le rapport. Seul un clic explicite valide une carte réussie. **Reprendre avec l’agent** remet la carte en cours avec le dernier échec.
- `rules` contient au plus 40 consignes de 1 à 500 caractères. Exemple : `["Tester la navigation au clavier avant livraison."]`. Ne partager que des instructions de confiance. Les agents de test peuvent exécuter des commandes dans le projet.

## Sur iPhone

Dans un projet, ouvrir **Kanban → … → Tests et mémoire** à côté d’**Apprentissage**. Modifier **Test IA automatique** puis toucher **Enregistrer**. Si le test est désactivé, le travail réussi passe directement dans **À tester**. Le mode **Accompagné** ou **Par lot** reste indépendant. Les décisions de validation et de reprise se prennent carte par carte.

Déplier **Règles** pour ajouter ou éditer une consigne. Dans **Leçons**, déplier un contexte pour modifier ses quatre champs ou ouvrir une carte source. Balayer une ligne vers la gauche pour la supprimer. Un changement non enregistré suspend la revue. Si le dépôt a changé depuis l’ouverture, le serveur refuse l’écriture et le brouillon reste disponible. Copier les modifications à conserver avant de recharger.

Pour le test automatisé sur simulateur, lancer depuis ce dépôt la commande suivante. Elle crée deux dépôts Git et une base SQLite temporaires, puis expose les routes de revue sur la boucle locale avec des réponses d’agent simulées.

```sh
MAESTRO_IOS_FIXTURE=1 node_modules/.bin/tsx --tsconfig server/tsconfig.json server/modules/kanban/tests/fixtures/ios-practice.ts
```

Installer la version Debug de Maestro sur le simulateur, puis exécuter `Tests/KanbanPracticeUITests.swift` dans une cible XCUITest du dépôt iOS. Le serveur contrôle les transitions après les enregistrements. L’arrêter avec Ctrl+C après le test.

## Apprentissage

Dans le menu du tableau iOS, ouvrir **Apprentissage**. Balayer une carte terminée à gauche pour l’ignorer ou à droite pour demander son analyse. Le serveur conserve les décisions dans SQLite par projet et par carte. Les choix ne changent pas la colonne. Une analyse interrompue ou rejetée peut être relancée. L’agent reçoit la demande, la branche et les 20 commentaires les plus récents, dont les rapports de test. Quand la branche existe encore, Maestro fournit aussi les statistiques des 12 derniers commits de la branche pendant la durée de la carte, sans auteur ni diff brut. L’agent doit examiner les changements pertinents avec Git et distinguer les vérifications attestées des contrôles manquants.

Une entrée de `lessons` se présente ainsi, avec les UUID réels des cartes sources consultables depuis l’éditeur.

```json
{
  "context": "Recherche de notifications",
  "steps": "Normaliser les accents de la requête et des titres.",
  "pitfalls": "Conserver les titres originaux pour l’affichage.",
  "checks": "Vérifier la recherche avec et sans accents.",
  "sources": ["adde757f-1ecf-4dcf-8c60-543c70a4e65d"]
}
```

Chaque champ textuel fait de 1 à 500 caractères. Les contextes équivalents par mots clés sont fusionnés et les sources cumulées. Utiliser des mots précis communs au titre ou à la description des futures cartes. Au démarrage, à la reprise et pendant les tests, les cinq dernières leçons correspondantes sont transmises et signalées dans les commentaires. Un nouvel échange dans le chat de la carte relit le fichier sans relancer la session.

Le JSON est strict, sans clés supplémentaires. Taille maximale de 256 000 octets, sans lien symbolique. Une erreur de validation indique le fichier et le champ à corriger. Les motifs privés courants (courriels, chemins personnels, identifiants longs, secrets usuels) sont filtrés dans les extraits et refusés dans les leçons. Le filtre ne reconnaît pas toute donnée personnelle. Relire les leçons avant de les versionner.
