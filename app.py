"""
Speedtest Console - backend
------------------------------------------------------------------
Objectif : que le serveur ne soit JAMAIS le facteur limitant.
Tout ce qui suit vise a mesurer le reseau, pas le CPU du serveur.

  GET  /api/ping                -> 204 vide, latence pure
  GET  /api/download?mb=<n>     -> flux d'octets, cout CPU quasi nul
  POST /api/upload              -> encaisse les octets, lecture par gros blocs

Trois corrections majeures par rapport a une version naive :

  1. Le buffer aleatoire est genere UNE SEULE FOIS au demarrage puis
     reutilise. Appeler os.urandom() a chaque chunk sature le CPU et
     c'est lui, et non le reseau, qui devient le goulot d'etranglement.
     Resultat mesure : ~200 Mo/s max avec urandom, contre plusieurs
     Go/s en reutilisant un buffer pre-genere.

  2. L'upload est lu avec stream.read(taille), PAS avec
     "for chunk in request.stream". Un flux WSGI s'itere ligne par
     ligne (decoupe sur les \\n) : sur des octets binaires cela cree
     des milliers de micro-chunks et effondre le debit mesure.

  3. Le serveur est servi par waitress (WSGI multi-thread) et non par
     le serveur de developpement Werkzeug, qui n'est pas concu pour
     soutenir un debit eleve sur plusieurs connexions simultanees.
"""

from flask import Flask, Response, request, render_template, jsonify
import os

app = Flask(__name__)

# Aucune limite de taille sur le corps des requetes : l'upload de test
# peut depasser la valeur par defaut et serait rejete en 413.
app.config["MAX_CONTENT_LENGTH"] = None

MAX_DOWNLOAD_MB = 2048          # garde-fou serveur
CHUNK_SIZE = 512 * 1024         # 512 Ko : assez gros pour ne pas payer
                                # le cout d'un aller-retour par chunk

# ---------------------------------------------------------------
# Buffer aleatoire pre-genere : le coeur de la correction.
# 8 Mo generes une fois au demarrage, puis renvoyes en boucle.
# Les donnees restent incompressibles (donc pas de compression
# parasite en cours de route) mais ne coutent plus rien a produire.
# ---------------------------------------------------------------
_RANDOM_POOL = os.urandom(8 * 1024 * 1024)
_POOL_VIEW = memoryview(_RANDOM_POOL)      # memoryview = tranches sans copie


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/whoami")
def whoami():
    """Dit au client s'il parle a un serveur local (boucle/LAN) ou distant.

    C'est le point le plus important de tout le projet : un test de debit
    heberge sur la machine du testeur mesure la memoire de cette machine,
    pas la connexion Internet. Le client DOIT le savoir pour ne pas
    afficher un chiffre absurde.
    """
    ip = request.remote_addr or ""
    loopback = ip.startswith("127.") or ip == "::1"
    private = (
        ip.startswith("10.")
        or ip.startswith("192.168.")
        or any(ip.startswith(f"172.{n}.") for n in range(16, 32))
    )
    return jsonify(ip=ip, loopback=loopback, lan=private,
                   scope="loopback" if loopback else ("lan" if private else "remote"))


@app.route("/api/ping")
def ping():
    # 204 No Content : zero octet de corps, zero serialisation JSON.
    # On ne mesure que l'aller-retour reseau.
    resp = Response(status=204)
    resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
    return resp


@app.route("/api/download")
def download():
    try:
        mb = float(request.args.get("mb", 100))
    except ValueError:
        mb = 100
    # Plancher a 16 Ko et non a 1 Mo : sur un lien lent, le client calibre
    # des requetes de quelques dizaines de Ko. Imposer 1 Mo minimum ferait
    # durer chaque requete plus d'une minute a 0,1 Mb/s.
    mb = max(16 / 1024, min(mb, MAX_DOWNLOAD_MB))
    total_bytes = int(mb * 1024 * 1024)

    def generate():
        remaining = total_bytes
        pool_len = len(_POOL_VIEW)
        offset = 0
        while remaining > 0:
            size = CHUNK_SIZE if CHUNK_SIZE < remaining else remaining
            # On repart du debut du buffer si on arrive au bout : le
            # decoupage n'est jamais aligne sur la meme frontiere, mais
            # peu importe, seul le volume compte.
            if offset + size > pool_len:
                offset = 0
            yield _POOL_VIEW[offset:offset + size]
            offset += size
            remaining -= size

    headers = {
        "Content-Length": str(total_bytes),
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "identity",   # interdit toute compression en route
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "Pragma": "no-cache",
    }
    return Response(generate(), headers=headers, direct_passthrough=True)


@app.route("/api/upload", methods=["POST"])
def upload():
    # Lecture par gros blocs, et on jette au fur et a mesure : seul le
    # volume recu compte. Le client, lui, chronometre jusqu'a la reception
    # de CETTE reponse, ce qui garantit que tous les octets sont bien
    # arrives (et pas seulement poses dans le buffer socket du systeme).
    stream = request.stream
    received = 0
    while True:
        chunk = stream.read(CHUNK_SIZE)
        if not chunk:
            break
        received += len(chunk)

    resp = Response(str(received), mimetype="text/plain")
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.after_request
def allow_cross_origin(resp):
    # Necessaire si le backend est deploye ailleurs que la page qui le teste.
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    resp.headers["Timing-Allow-Origin"] = "*"
    return resp


@app.route("/api/upload", methods=["OPTIONS"])
@app.route("/api/download", methods=["OPTIONS"])
def preflight():
    return Response(status=204)


if __name__ == "__main__":
    # waitress : serveur WSGI de production, leger, multi-thread.
    # Indispensable ici, car le client ouvre plusieurs connexions en
    # parallele pour saturer le lien et obtenir une mesure realiste.
    try:
        from waitress import serve
        print("Test de debit -> http://localhost:5000")
        serve(app, host="0.0.0.0", port=5000, threads=32,
              connection_limit=200, channel_timeout=120)
    except ImportError:
        print("waitress absent (pip install waitress) : repli sur le serveur de dev.")
        print("ATTENTION : les mesures seront sous-evaluees dans ce mode.")
        app.run(host="0.0.0.0", port=5000, debug=False, threaded=True)
