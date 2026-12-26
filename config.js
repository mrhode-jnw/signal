// Öffentlicher Schlüssel, darf hier stehen.
// statusUrl: verschlüsselte Kennzahlen für die Kachel oben und die letzten Mitteilungen zum Nachholen,
//   falls ein Push ein Gerät nicht erreicht hat (nur das jeweilige Gerät kann seinen Eintrag lesen).
// shortcuts: Schnellzugriff oben neben dem Zahnrad (Name und Link; die Seiten selbst bleiben privat).
window.SIGNAL_CONFIG = {
  shortcuts: [
    { label: "Cockpit", url: "https://claude.ai/artifact/PsJ1fywKkQ4HVRbbsx52m3" },
    { label: "Marketing Reporting", url: "https://claude.ai/artifact/NzMyJDLVY7neW1Y6g8H8Q6" }
  ],
  statusUrl: "https://api.github.com/repos/mrhode-jnw/signal/contents/status.json?ref=status",
  publicKey: "BJB7ViQFexS-0RgJ5zcVFjPDp3YWKIv6By7gj8-5l-jbcHyL6Y1vInoZfj1ZeA_7g0Czpxc5mGj8jIRnDeSOamk" };
