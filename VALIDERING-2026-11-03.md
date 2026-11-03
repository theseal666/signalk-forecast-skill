# Validering mot insamlad data, 2026-11-03

Underlaget är hela arkivet som fanns kvar på desktop-debian, 1764 prognoskörningar
och 8412 observationer mellan 2026-10-20 00:05 och 2026-11-02 13:45, alltså 13,6
dygn över sex ViVa-stationer och fem modeller. Allt nedan är räknat om från
rådatan med app:ens egna definitioner av lead-buckets och parningsfönster, och
sedan kontrollräknat med en oberoende implementation.

## Måseskär har poängsatt modellerna mot nordlig vind i två veckor

Station 218, Måseskär (SMHI), har exakt ett enda unikt riktningsvärde i hela
arkivet. Samtliga 1401 observationer står på 0 radianer medan farten varierar
normalt, från stiltje upp till 23,3 m/s. Riktningen är alltså konstant norr
under hela perioden.

Effekten är att alla fem modeller får 102 till 115 graders dirMAE vid Måseskär,
vilket är sämre än att gissa helt slumpmässigt. Eftersom 90 grader är
medelfelet för en slumpad riktning ligger stationen under den nivån.

Det syns i det sammanlagda resultatet. Med Måseskär inräknad hamnar dirMAE vid
24 timmars lead på 37 till 42 grader för alla modeller. Utan Måseskär, och med
modellerna jämförda på samma urval, hamnar samma siffra på 23 till 27 grader.
Ordningen mellan modellerna kastas också om.

| | med Måseskär | utan Måseskär, parvis urval |
| :--- | ---: | ---: |
| ecmwf_ifs025 | 37,6 | 23,3 |
| gfs_seamless | 41,9 | 27,3 |
| icon_seamless | 37,4 | 22,7 |
| knmi_harmonie | 40,0 | 27,4 |
| metno_seamless | 36,8 | 23,1 |

Felet går inte att återskapa idag. En körning genom `fetchStationWind(218)` nu
ger dirDeg 8, ViVa svarar med Heading 12 på upprepade anrop, och den första
observationen som skrevs efter omstarten 2026-11-03 21:28 står på 9,4 grader
för Måseskär. Inmatningsvägen fungerar alltså, och nollorna var ett tillstånd
uppströms som sedan lagat sig. Antingen stod
SMHI-matningen still på 0 under perioden, eller så fanns ett glapp som sedan
lagat sig själv. Vilket av dem spelar mindre roll, för verktyget märkte
ingenting. Det som behövs är en kvalitetsgrind som vägrar poängsätta mot en
station vars riktning har noll varians över ett dygn, och som säger det i
webbappen i stället för att tysta räkna vidare.

## Fartbias är den stora felkällan och den rapporteras inte alls

Verktyget rapporterar dirBias och ber användaren korrigera med den. Något
motsvarande för fart finns inte, och det är där det största felet ligger.

Räknat över lead 0 till 36 timmar, med Måseskär utesluten, läser ECMWF på
Skallen 4,25 m/s när det blåser 7,72. Det är en faktor 1,79. KNMI på
Mitholmarna ligger på faktor 2,17. Det är inte en justering i marginalen, det
är nära halva vinden.

| station | modell | dirMAE | dirBias | fartbias m/s | faktor prognos till utfall |
| :--- | :--- | ---: | ---: | ---: | ---: |
| hamneskar | ecmwf | 18,1 | +0,8 | -1,07 | 1,16 |
| hamneskar | icon | 16,4 | -4,4 | -0,02 | 1,00 |
| hamneskar | knmi | 21,8 | +0,8 | -2,30 | 1,44 |
| mitholmarna | icon | 23,4 | +5,8 | -2,36 | 1,57 |
| mitholmarna | knmi | 34,1 | +19,8 | -3,50 | 2,17 |
| mitholmarna | metno | 26,8 | +9,2 | -0,91 | 1,16 |
| skallen | ecmwf | 22,1 | -0,0 | -3,42 | 1,79 |
| skallen | gfs | 25,1 | -0,4 | +0,15 | 0,98 |
| skallen | metno | 20,3 | +1,3 | -0,97 | 1,14 |
| stenungsund-143 | ecmwf | 28,8 | -12,1 | -0,22 | 1,05 |
| stenungsund-143 | icon | 38,5 | -29,3 | -0,85 | 1,23 |
| vinga | icon | 15,8 | -0,5 | -0,33 | 1,04 |
| vinga | knmi | 17,7 | +9,0 | -0,34 | 1,05 |

Mönstret är systematiskt och känns igen. De grova modellerna slätar ut
kontrasten mellan land och hav, så ju mer exponerad stationen är desto mer
underskattar de. ECMWF på 0,25 graders upplösning har en cell på knappt 30
kilometer, och en klippa i skärgården hamnar i en cell som till stor del är
land. MET Norway och GFS ligger rätt i fart över hela linjen, med faktor 1,03
till 1,06, och är de enda som går att använda rakt av utan fartkorrigering.

Ett förslag är att rapportera en multiplikativ fartfaktor per station och
modell vid sidan av dirBias, snarare än en fartbias i m/s. Faktorn är stabil
över vindstyrkor på ett sätt som en absolut bias inte är, och den går att
använda direkt när man väljer segel.

## Stenungsund kanaliserar vinden och det syns i varje modell

Alla fem modeller har en kraftig negativ riktningsbias vid Stenungsund, från
-12 grader för ECMWF till -29 grader för ICON. Ingen annan station visar
något liknande samfällt utslag. Det är Hakefjordens korridor som vrider vinden
och som ingen av modellerna fångar i terrängen.

Det här är precis vad verktyget är byggt för att hitta, och det är det
tydligaste exemplet i hela arkivet på en lokal korrigering som är värd att
tillämpa.

## Rankningen bygger på olika urval för olika modeller

I de korta bucketarna har modellerna olika antal par. Vid 1 timmes lead har
ECMWF 276 par, GFS 240, ICON 348 och KNMI 348. Modellerna jämförs alltså inte
mot samma väder, utan var och en mot sitt eget urval.

Totalrankningen över de fem fungerande stationerna, lead 0 till 36 timmar, med
alla modeller tvingade till samma 7929 par, ser ut så här.

| modell | dirMAE | dirBias | fartfaktor |
| :--- | ---: | ---: | ---: |
| icon_seamless | 22,8 | -5,6 | 1,18 |
| ecmwf_ifs025 | 23,7 | +1,8 | 1,34 |
| metno_seamless | 24,3 | -1,7 | 1,06 |
| knmi_harmonie | 27,6 | +2,6 | 1,40 |
| gfs_seamless | 27,9 | -3,1 | 1,03 |

ICON vinner på riktning men har en stabil vänsterlutning på knappt sex grader
som är värd att korrigera bort. MET Norway ligger tredje på riktning men är
den enda som är rätt i både riktning och fart utan korrigering, vilket gör den
till den tryggaste utan förarbete.

## Persistensjämförelsen håller inte över lead-tiderna

Skicklighetsmåttet mot persistens är negativt för alla modeller upp till 12
timmars lead, kraftigt så vid 1 timme där det ligger kring -3. Att det är
negativt på de korta horisonterna är väntat och README förklarar varför,
eftersom persistens har 8,3 graders medelfel vid 1 timmes lead och ingen
prognosmodell kommer under det.

Det README däremot hänvisar till, att titta på 12 till 48 timmar för att
bedöma om en modell tillför något, håller inte i den här datan. Vid 12 timmar
ligger alla fem modeller fortfarande negativt, mellan -0,17 och -0,27. Först
vid 24 timmar vänder det, och då knappt, med skill mellan 0,01 och 0,13. Bäst
blir det vid 2 dygn, kring 0,30. Det användbara fönstret är alltså 24 timmar
till 2 dygn, inte 12 till 48.

Allvarligare är att persistensens eget medelfel inte växer monotont med
lead-tiden. Det ligger på 58,7 grader vid 2 dygn men 43,2 grader vid 5 dygn.
Persistens kan inte bli bättre på längre horisont för samma väder, så det
betyder att bucketarna innehåller olika urval av giltighetstider och därmed
olika väder. Jämförelser mellan bucketar, och signalen om bästa modell per
horisont som webbappen visar, vilar därmed på ett antagande som datan inte
bär.

## De korta bucketarna täcker bara halva dygnet

Med `fetchIntervalHours` satt till 4 kan bucketarna för 1, 2 och 3 timmar bara
innehålla giltighetstider nära hämtningstillfällena. Räknat på arkivet täcker
de 12 av 24 klocktimmar. Bucketarna från 6 timmar och uppåt täcker alla 24.

Det betyder att korttidsstatistiken är systematiskt skev mot vissa tider på
dygnet, och därmed mot vissa vindregimer. Sjöbrisens omslag på eftermiddagen
hamnar antingen alltid eller aldrig i urvalet beroende på var
hämtningstillfällena ligger. För ett verktyg som ska svara på vilken modell
som fångar skiften är det en ganska central lucka.

## Arkivet kastas efter 14 dagar

`retentionDays` står på 14 och `store.prune` kör en gång per dygn, så allt
före 2026-10-20 är borta. Det finns inget längre underlag att gå tillbaka till,
och det kommer aldrig att finnas så länge inställningen står kvar.

Rådatan är stor, 17 MB prognoser för två veckor, så att spara allt för evigt
är inte rimligt. De färdiga paren är däremot små. Om de deduppade paren
skrevs till ett eget arkiv som aldrig gallras skulle verktyget kunna säga
något om säsong, om en modell är bättre i pålandsvind än i frånlandsvind, och
om en korrigering håller över tid i stället för bara över två veckor.

## Insamlingen stod still i trettio timmar

Stationsindexet hämtas en gång vid uppstart och sedan en gång per dygn. När
hämtningen misslyckas vid start finns inga lokationer alls, och då hämtas
inga prognoser och pollas inga observationer förrän nästa dygnsförsök.

Det är vad som hände. Maskinen var nere och tjänsten startade 2026-11-03
20:02:42, varpå stationsindexet föll på att nätet inte var uppe. Loggen visade
en enda rad om att hämtningen misslyckats och därefter `0 runs archived
total, 0 errors`, utan att något i webbappen antydde att insamlingen låg nere.
Tjänsten startades om 21:23 och arkiverar igen.

Stationsindexet försöker nu om på egen hand, från 15 sekunder upp till 10
minuter och sedan var tionde minut tills det lyckas, i både fristående läge
och som Signal K-plugin. En hämtningscykel utan lokationer säger varför i
stället för att rapportera en ren tom cykel, och `/api/status` avslutas med
ett omdöme som namnger felet i den ordning det uppstod, med orsaken först.
Detsamma fångar vilket framtida glapp som helst, inte bara det här.
