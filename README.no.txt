Styr datamaskinen din fra Homey med en enkel enhetsflis og Flow-handlinger. Slå den på med Wake-on-LAN, se om den er tilgjengelig på nettverket, og slå den av eksternt via SSH når du er ferdig.

Datamaskin er nyttig i hverdagsrutiner som å starte en medie-PC før filmkveld, slå på en arbeidsstasjon når du kommer hjem, eller slå av en maskin automatisk ved leggetid. Legg til en eller flere datamaskiner i Homey, konfigurer nettverks- og SSH-innstillinger, og styr dem sammen med resten av hjemmet ditt.

Dette gjør appen
- Starter datamaskiner med Wake-on-LAN.
- Overvåker om hver datamaskin er tilgjengelig fra Homey.
- Slår av datamaskiner via SSH.
- Legger til Flow-handlingskort for å starte eller slå av en valgt datamaskin.
- Støtter flere datamaskiner, hver med egne innstillinger.

Før du legger til en enhet
- Aktiver Wake-on-LAN i datamaskinens BIOS eller UEFI og operativsystem.
- Gi datamaskinen en fast lokal IP-adresse eller DHCP-reservasjon.
- Aktiver SSH hvis du bruker SSH-funksjoner.
- Noter datamaskinens IP-adresse og MAC-adresse samt SSH-innstillinger ved behov.
- For Linux og macOS må SSH-brukeren ha lov til å kjøre `sudo shutdown -h now`.

Slik fungerer det
- Når du slår på enheten, sendes en Wake-on-LAN-pakke.
- Når du slår av enheten, kobler appen til via SSH og kjører den konfigurerte avslåingskommandoen.
- Homey viser datamaskinen som tilkoblet hvis minst én av adressene svarer.

Overvåkingsmetode
- Kun ICMP (standard) sender ping. Blokkert ping kan få en påslått datamaskin til å vises som frakoblet. Hvis verken systemets ping-kommando eller den innebygde ICMP-funksjonen virker, viser Homey en advarsel og beholder sist kjente status til overvåkingen fungerer igjen.
- Kun SSH sjekker SSH-porten uten å logge inn.
- SSH med ICMP som reserve sender bare ping hvis ingen adresser svarer på SSH-porten. Hvis datamaskinen svarer på ping, vises den som tilkoblet med en SSH-advarsel. Dette erstatter SSH + ping for eksisterende enheter.

Nettverkssjekker kan vekke enkelte datamaskiner. Batteriovervåking og strømstyring via SSH krever fortsatt SSH-innlogging.
