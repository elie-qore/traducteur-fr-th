# Traducteur vocal FR ⇄ TH (Google Gemini)

Application mobile (PWA, installable sur l'écran d'accueil) de traduction vocale instantanée entre le français et le thaï.

- **🇫🇷 Je parle** : tu parles en français → traduction lue à voix haute en thaï.
- **🇹🇭 พูดภาษาไทย** : ton interlocuteur parle en thaï → traduction lue en français.
- Appuie une fois pour parler. L'enregistrement s'arrête tout seul après ~1,5 s de silence (ou ré-appuie pour arrêter).
- Historique de la conversation à l'écran, bouton 🔊 pour réécouter (sans repayer la voix).

## Fonctionnement (Google Gemini Live)

L'app ouvre une connexion en temps réel avec **`gemini-4-live`** : le micro est envoyé en continu pendant que tu parles, et dès la fin de ta phrase (0,7 s de silence) le modèle dit la traduction d'un seul trait. Les textes (ce qui a été dit et la traduction) s'affichent en direct.

- **Délai mesuré : la voix démarre 1,2 à 1,7 s après la fin de la phrase.**
- Le modèle a pour consigne de traduire à la première personne, sans jamais répondre aux questions.
- `gemini-4-live-translate` (traduction simultanée) a été testé : plus rapide, mais sa voix hésite en milieu de phrase. Écarté.

Aucun serveur : l'app se connecte directement à Google depuis le téléphone ; la clé est stockée uniquement dans le navigateur du téléphone.

## Coût

Tarifs `gemini-4-live` au 14/12/2026 (à vérifier sur la page Pricing de Google) : environ 0,005 $ par minute d'audio entendu et 0,018 $ par minute de voix produite. Un échange de quelques secondes coûte moins d'un dixième de centime : **environ 1 $ pour 1 000 phrases traduites**.

## Installation sur Android (APK, sans Play Store)

**Le plus simple :** sur le téléphone, ouvre la page **Releases** de ce dépôt GitHub (connecté à ton compte GitHub si le dépôt est privé) et télécharge `Traducteur-FR-TH.apk` dans la dernière version.

Autres moyens :

Le fichier **`Traducteur-FR-TH.apk`** contient toute l'app (pas besoin d'hébergement).

1. Envoie l'APK sur ton téléphone (Google Drive, e-mail, WhatsApp à toi-même, ou câble USB).
2. Sur le téléphone, ouvre le fichier. Android demande d'autoriser l'installation d'applis depuis cette source (Drive, Fichiers…) : accepte.
3. Ouvre l'app **FR ⇄ TH** → ⚙︎ Réglages → colle ta clé Google (https://aistudio.google.com → « Get API key ») → Enregistrer.
4. Au premier appui sur un bouton, autorise le micro.

Avec un câble USB et le mode développeur activé : `adb install -r Traducteur-FR-TH.apk`.

### Reconstruire l'APK après une modification

Les fichiers de l'app sont dans `www/`. Puis :

```
export JAVA_HOME=/opt/homebrew/opt/openjdk@21 ANDROID_HOME=~/Library/Android/sdk
npm run apk
```

L'APK est produit dans `android/app/build/outputs/apk/debug/app-debug.apk`.

## Réglages

- **Particule de politesse** : ครับ si tu es un homme, ค่ะ si tu es une femme.
- **Voix** : 8 voix Google au choix (hommes et femmes), une pour le thaï et une pour le français.

## Fichiers

- `www/index.html` / `www/style.css` : interface
- `www/app.js` : micro en continu, connexion Gemini Live, lecture de la voix traduite
- `android/` : projet Android (Capacitor) qui emballe `www/` dans l'APK
