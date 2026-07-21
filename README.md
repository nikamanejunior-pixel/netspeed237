# Débit du lien — test de connectivité

Mesure **latence**, **gigue**, **latence sous charge (bufferbloat)**,
**réception** et **émission**.

```bash
py
python3 app.py            # -> http://localhost:5000
```

---

## ⚠️ À lire en premier : ce que mesure réellement un test de débit

Un test de débit ne mesure **que le chemin entre le navigateur et le serveur
qu'il interroge**. Rien d'autre.

Si le serveur Flask tourne sur ta propre machine et que tu ouvres
`localhost:5000`, le test parcourt la **boucle locale** : les données ne
quittent jamais l'ordinateur. Tu mesures la bande passante de ta mémoire vive,
pas ta connexion Internet. C'est ainsi qu'on obtient **1000 Mb/s sur un lien 3G
à 0,1 Mb/s** — le calcul est juste, la cible est fausse.

L'appli propose donc deux cibles :

| Cible | Ce qui est mesuré | Quand l'utiliser |
|---|---|---|
| **Internet** *(défaut)* | Points de mesure publics Cloudflare | Comparer avec Speedtest, nPerf, fast.com |
| **Serveur local** | Le serveur Flask de ce projet | Qualifier un Wi-Fi ou un câblage LAN |

En mode *Serveur local*, `/api/whoami` demande au **serveur** quelle adresse il
voit. Si c'est du loopback ou du LAN, une bannière le dit explicitement — le
chiffre reste affiché, mais tu sais ce qu'il vaut.

> **Non vérifié depuis mon environnement :** les points Cloudflare
> (`speed.cloudflare.com/__down` et `__up`) n'ont pas pu être testés d'ici, mon
> accès réseau étant restreint. S'ils ne répondent pas, l'appli te le dira et tu
> pourras déployer ce backend sur un VPS ou un hébergeur gratuit — le CORS est
> déjà en place — puis pointer `TARGETS.internet` dessus.

---

## Calibrage adaptatif

Un jeu de réglages unique ne peut pas servir à la fois un lien 3G à 0,1 Mb/s et
une fibre à 1 Gb/s. Une sonde de 256 Ko estime d'abord le débit, puis **tous**
les paramètres en découlent :

| Lien | Flux | Requête | Bloc TX | Warm-up | Sondes |
|---|---|---|---|---|---|
| 3G lent (0,1 Mb/s) | 1 | 37 Ko | 16 Ko | 600 ms | 500 ms |
| 3G (0,6 Mb/s) | 1 | 220 Ko | 55 Ko | 600 ms | 500 ms |
| ADSL (8 Mb/s) | 2 | 1,4 Mo | 366 Ko | 600 ms | 180 ms |
| 4G (35 Mb/s) | 4 | 3,1 Mo | 801 Ko | 1600 ms | 180 ms |
| Fibre (300 Mb/s) | 6 | 17,9 Mo | 4,5 Mo | 1600 ms | 180 ms |

Chaque requête vise **~3 s de données**, quel que soit le lien.

Pourquoi c'est indispensable — avec les anciens réglages fixes sur un lien 3G :

- requête de 2048 Mo → **48 heures** pour une seule requête ;
- bloc d'émission de 2 Mo → 28 s par bloc, coupé par le timeout ;
- 6 flux sur une machine modeste → le CPU sature, et c'est lui qu'on mesure.
  C'est ce qui expliquait les **124 ms de latence sur du loopback** (attendu :
  ~0,1 ms).

Sur lien lent, **un seul flux suffit** à saturer la liaison ; en ouvrir plus
n'ajoute que de la contention.

---

## Méthode

1. **Flux multiples** — une seule connexion TCP ne remplit pas un lien rapide
   (*slow start*, fenêtre de congestion). Nombre choisi par le calibrage.
2. **Warm-up exclu** — les premières secondes sont la montée en charge. Durée
   adaptée : le slow start se termine d'autant plus vite que le lien est lent.
3. **Arrêt sur stabilité** — échantillonnage toutes les 180 ms ; arrêt dès que
   le coefficient de variation des 8 derniers passe sous 5,5 %. 4–6 s par phase,
   11 s maximum.
4. **Latence sous charge** — sondes tirées *pendant* le transfert. Un lien peut
   afficher 300 Mb/s et rester pénible en visio si ses tampons gonflent.
5. **Gigue RFC 3550** — moyenne des écarts **consécutifs**, pas l'écart-type :

   | Série de latences | Écart-type | Gigue |
   |---|---|---|
   | `10 10 10 30 30 30` (dérive lente) | 10,00 | **4,0** |
   | `10 30 10 30 10 30` (ça saute) | 10,00 | **20,0** |

**Chiffre final** : octets réellement transférés en régime établi ÷ durée de ce
régime. Pas de 90ᵉ centile flatteur — tu obtiens ce qu'un vrai transfert
atteindrait.

**Autres précautions** : ping en `204 No Content` ; chrono d'émission arrêté à
la réponse du serveur et non aux événements `progress` (qui surévaluent
l'upload) ; tampons aléatoires pré-générés côté client et serveur ;
`Content-Encoding: identity` ; timeout de 25 s par requête ; plancher serveur à
16 Ko par requête.

---

## Design

Direction : **traceur papier d'instrument de mesure**. Papier millimétré, encres
de plotter — vert d'eau pour la réception, carmin pour l'émission, bleu pour la
latence — typographie condensée type sérigraphie de face avant.

L'élément signature est la **trace tracée en direct** plutôt qu'un cadran : un
lien oscillant entre 20 et 200 Mb/s et un lien stable à 110 Mb/s affichent la
même moyenne. Seule la courbe distingue les deux.

Responsive, focus clavier visible, `prefers-reduced-motion` et
`prefers-color-scheme: dark` respectés.

---

## Réglages

`static/script.js` : `TARGETS` (cibles), `STABLE_COV` (seuil d'arrêt),
`MIN_MEASURE` / `MAX_MEASURE`, bornes `MIN_REQ` / `MAX_REQ`.

Lien mobile très instable : monte `STABLE_COV` à 0,15, sinon le test ira
toujours jusqu'au maximum — un lien 3G ne se stabilise jamais à 5,5 %.


---

## Affichage des unités

Le débit est affiché dans l'unité qui lui convient, avec toujours **3 chiffres
significatifs** — ni bruit décimal, ni précision perdue :

| Débit réel | Affiché |
|---|---|
| 0,082 Mb/s | `82.0 kb/s` |
| 0,6 Mb/s | `600 kb/s` |
| 0,9994 Mb/s | `999 kb/s` |
| 0,9999 Mb/s | `1.00 Mb/s` |
| 94,2 Mb/s | `94.2 Mb/s` |
| 1250 Mb/s | `1.25 Gb/s` |

Le seuil de bascule est placé à 0,9995 pour qu'un `1000 kb/s` incohérent
n'apparaisse jamais. L'axe du traceur suit les mêmes règles et se **recalcule
dans les deux sens** : sur un lien à 82 kb/s, un axe bloqué à 1 Mb/s aplatirait
la courbe contre l'abscisse.

## Direction visuelle

**Télémétrie holographique.** Substrat bleu-violet profond, encres
luminescentes. Le triptyque reste indexé sur la fonction — menthe pour la
réception, magenta pour l'émission, pervenche pour la latence : la couleur
porte l'information, elle ne décore pas.

La disposition est inchangée. Ce qui change : halo sur le tracé et sur les
valeurs (rendu par `shadowBlur` sur le canvas), repères de viseur aux angles du
traceur, balayage lent signalant l'échantillonnage continu, filet lumineux sur
l'arête haute du boîtier, et bouton en dégradé traversant les trois encres.

L'éclat est réservé au tracé et aux valeurs mesurées. Tout le reste — grille,
filets, libellés — reste sourd, pour que le regard aille à la donnée.
`prefers-reduced-motion` désactive balayage et transitions.
