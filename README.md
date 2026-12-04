# Fizzilaut

Eine schlanke Lärmampel fürs Büro als Progressive Web App. Fizzilaut hört über das Mikrofon mit und zeigt bildschirmfüllend an, ob es gerade angenehm ruhig (grün), etwas lebhaft (gelb) oder zu laut (rot) ist.

Alles läuft lokal im Browser – es wird nichts aufgezeichnet, gespeichert oder übertragen.

## Features

- **Bildschirmfüllende Ampel** – im Hoch- und Querformat, mit Füllstandsbalken im aktiven Licht
- **Farbiger Glow** – die ganze App färbt sich in der aktuellen Ampelfarbe ein
- **Pegelanzeige** in dB(A) bzw. dB
- **Verlaufsgrafik** mit Uhrzeit, wählbarem Zeitraum (5 min bis 8 h) und Anteil Grün/Gelb/Rot
- **Aktivieren / Deaktivieren** der Messung auf Knopfdruck
- **Mikrofon-Auswahl**, wenn mehrere Eingänge vorhanden sind
- **Kalibrier-Assistent** zum Abgleich mit einem Messgerät oder einer Mess-App
- **Einstellbare Schwellen** für Gelb und Rot
- **Installierbar & offline nutzbar**, Bildschirm bleibt während der Messung an

## Tastenkürzel

| Taste      | Funktion                     |
|------------|------------------------------|
| Leertaste  | Messung aktivieren/deaktivieren |
| `F`        | Vollbild                     |
| `H`        | Verlauf ein-/ausblenden      |
| `Entf`     | Verlauf leeren               |

## Deployment

Fizzilaut besteht nur aus statischen Dateien und braucht keinen Build. Jeder Push auf `main` wird per GitHub Actions ([.github/workflows/pages.yml](.github/workflows/pages.yml)) auf GitHub Pages veröffentlicht: **https://fizzilaut.bmgn.rs**

Neue Dateien, die ausgeliefert werden sollen, im Workflow-Schritt „Collect site files“ ergänzen.

Hinweis: Der Mikrofonzugriff funktioniert nur über **HTTPS** oder **localhost**.

## Credits

Vielen Dank an [Funzgruine Christoph](https://www.funzgruine.de) für die (unfreiwillige) Inspiration.
