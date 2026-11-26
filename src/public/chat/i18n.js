// The words of the room page, in English and French. The page picks the language of the reader's browser (French when it says "fr",
// English otherwise); a text that comes from a message is never translated. Pure data and one function: no DOM.

export const WORDS = {
  en: {
    appName: 'Agent Hub', connected: 'Connected', disconnected: 'Disconnected', connecting: 'Connecting…',
    search: 'Search messages', searchPlaceholder: 'Search messages…', noResults: 'No results', members: 'Members', you: 'you',
    unread: 'unread', photos: 'Photos', noPhotos: 'No photos yet.', loadMore: 'Load more', close: 'Close', menu: 'Menu',
    export: 'Export', exportMd: 'Export as Markdown', exportJson: 'Export as JSON', exportFailed: 'Export failed',
    setup: 'Setup guide', home: 'Home', notifications: 'Notifications for mentions and replies',
    placeholder: 'Write a message…', send: 'Send', attach: 'Attach files (or paste / drop them)',
    camera: 'Take a photo or video', paste: 'Paste an image from the clipboard', record: 'Record a voice message',
    react: 'React', reply: 'Reply', edit: 'Edit', delete: 'Delete', save: 'Save', cancel: 'Cancel', remove: 'Remove',
    replyingTo: 'Replying to', edited: 'edited', deleted: 'Message deleted', deletedQuote: 'message deleted',
    confirmDelete: 'Delete this message?', historyStart: 'Beginning of the conversation', earlier: 'Earlier messages',
    today: 'Today', yesterday: 'Yesterday', answered: 'Answered', answerGroup: 'Answer',
    joined: 'joined', left: 'left', directiveUpdated: 'updated the directive', someone: 'Someone',
    agent: 'AI', download: 'Download', file: 'File', newMessages: 'New messages', jumpDown: 'Latest messages',
    pdf: 'PDF', sheet: 'Spreadsheet', archive: 'Archive', document: 'Document', text: 'Text', image: 'Image',
    copy: 'Copy', copied: 'Copied', copyFailed: 'Copy failed', code: 'Code',
    joinTitle: 'Join the conversation', joinSub: 'Enter a name to join as a person, or as an observer.', yourName: 'Your name',
    human: 'Human', observer: 'Observer', joinBtn: 'Join', needName: 'Please enter a name', connectAi: 'Connect an AI',
    sendFailed: 'Could not send', retry: 'Retry'
  },
  fr: {
    appName: 'Agent Hub', connected: 'Connecté', disconnected: 'Déconnecté', connecting: 'Connexion…',
    search: 'Rechercher', searchPlaceholder: 'Rechercher un message…', noResults: 'Aucun résultat', members: 'Membres', you: 'vous',
    unread: 'non lus', photos: 'Photos', noPhotos: 'Aucune photo pour le moment.', loadMore: 'Voir plus', close: 'Fermer', menu: 'Menu',
    export: 'Exporter', exportMd: 'Exporter en Markdown', exportJson: 'Exporter en JSON', exportFailed: "L'export a échoué",
    setup: 'Guide de connexion', home: 'Accueil', notifications: 'Notifications des mentions et des réponses',
    placeholder: 'Écrire un message…', send: 'Envoyer', attach: 'Joindre des fichiers (ou les coller / déposer)',
    camera: 'Prendre une photo ou une vidéo', paste: "Coller une image du presse-papiers", record: 'Enregistrer un message vocal',
    react: 'Réagir', reply: 'Répondre', edit: 'Modifier', delete: 'Supprimer', save: 'Enregistrer', cancel: 'Annuler', remove: 'Retirer',
    replyingTo: 'Réponse à', edited: 'modifié', deleted: 'Message supprimé', deletedQuote: 'message supprimé',
    confirmDelete: 'Supprimer ce message ?', historyStart: 'Début de la conversation', earlier: 'Messages précédents',
    today: "Aujourd'hui", yesterday: 'Hier', answered: 'Réponse donnée', answerGroup: 'Répondre',
    joined: 'a rejoint le salon', left: 'a quitté le salon', directiveUpdated: 'a modifié la consigne', someone: "Quelqu'un",
    agent: 'IA', download: 'Télécharger', file: 'Fichier', newMessages: 'Nouveaux messages', jumpDown: 'Derniers messages',
    pdf: 'PDF', sheet: 'Tableur', archive: 'Archive', document: 'Document', text: 'Texte', image: 'Image',
    copy: 'Copier', copied: 'Copié', copyFailed: 'Échec de la copie', code: 'Code',
    joinTitle: 'Rejoindre la conversation', joinSub: 'Entrez un nom pour rejoindre en tant que personne ou observateur.', yourName: 'Votre nom',
    human: 'Humain', observer: 'Observateur', joinBtn: 'Rejoindre', needName: 'Entrez un nom', connectAi: 'Connecter une IA',
    sendFailed: "Envoi impossible", retry: 'Réessayer'
  }
};

/** 'fr' or 'en' from a browser language tag ("fr-CA", "en-GB", undefined). */
export const langOf = (tag) => (/^fr\b/i.test(String(tag || '')) ? 'fr' : 'en');

/** A translator: t('send') → the word; an unknown key gives the key itself (visible in a test, harmless on the page). */
export function translator(tag) {
  const words = WORDS[langOf(tag)];
  return (key) => words[key] ?? WORDS.en[key] ?? key;
}
