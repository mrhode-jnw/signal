# Signal

Kleine installierbare Web-App (PWA) für eigene Push-Mitteilungen. Diese Seite enthält
nur die App; der Versand läuft getrennt. Geheimnisse stehen hier nicht.

Auf iPhone und iPad: in Safari öffnen, teilen → „Zum Home-Bildschirm“, dann die App
von dort starten und „Mitteilungen aktivieren“ wählen.

Kommt ein Push nicht an, holt die App die Mitteilung beim nächsten Öffnen nach: Der Versand legt
die letzten Mitteilungen verschlüsselt je Gerät neben die Kennzahlen (Zweig `status`,
`status.json`); nachgeholte Einträge tragen den Vermerk „nachgeholt“.
