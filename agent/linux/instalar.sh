#!/bin/sh
# Instala (ou atualiza) o agente do Painel Self-Checkout.
# Uso (como root, na pasta onde estão os arquivos):
#   sh instalar.sh            -> loja e PDV lidos do AcruxPDV (AcruxPDV.info)
#   sh instalar.sh LOJA PDV   -> força loja e PDV
#
# Detecta o tipo de caixa:
#   - python3 + systemd (Ubuntu): agente.py como serviço systemd
#   - só perl (ex.: Slackware 14): agente.pl iniciado pelo /etc/rc.d/rc.local, com reinício automático
set -e
LOJA="$1"
PDV="$2"

if command -v python3 >/dev/null 2>&1 && command -v systemctl >/dev/null 2>&1; then
  TIPO=python
elif command -v perl >/dev/null 2>&1 && perl -MHTTP::Tiny -MJSON::PP -e 1 2>/dev/null; then
  TIPO=perl
else
  echo "Nem python3+systemd nem perl (com HTTP::Tiny e JSON::PP) encontrados neste caixa."
  exit 1
fi
echo "Tipo de caixa: $TIPO"

GRUPO=$(id -gn nobody 2>/dev/null || echo nogroup)
mkdir -p /opt/painel-self /etc/painel-self

if [ ! -f /etc/painel-self/agente.conf ]; then
  cp agente.conf /etc/painel-self/agente.conf
fi
# Ao atualizar, o endereço do(s) painel(is) sempre vem do pacote (o resto da configuração fica).
NOVO_SERVIDOR=$(grep '^SERVIDOR=' agente.conf | head -n 1 | tr -d '\r')
if [ -n "$NOVO_SERVIDOR" ]; then
  if grep -q '^SERVIDOR=' /etc/painel-self/agente.conf; then
    sed -i "s|^SERVIDOR=.*|$NOVO_SERVIDOR|" /etc/painel-self/agente.conf
  else
    echo "$NOVO_SERVIDOR" >> /etc/painel-self/agente.conf
  fi
  echo "Painel: ${NOVO_SERVIDOR#SERVIDOR=}"
fi
if [ -n "$LOJA" ] && [ -n "$PDV" ]; then
  sed -i "s/^#\?\s*LOJA=.*/LOJA=$LOJA/; s/^#\?\s*PDV=.*/PDV=$PDV/" /etc/painel-self/agente.conf
fi
# O token fica legível só para root e para o usuário do serviço.
# Chaves que o conf do caixa ainda não tem (ex.: BANCO_*, que saiu do código na 1.30.1): copia do pacote.
for CHAVE in LER_BANCO BANCO_USUARIO BANCO_SENHA BANCO_NOME; do
  if ! grep -q "^$CHAVE=" /etc/painel-self/agente.conf && grep -q "^$CHAVE=" agente.conf; then
    grep "^$CHAVE=" agente.conf | head -n 1 | tr -d '\r' >> /etc/painel-self/agente.conf
  fi
done
chown root:"$GRUPO" /etc/painel-self/agente.conf
chmod 640 /etc/painel-self/agente.conf

# Instalação pelo painel ("Instalar agente" na Saúde). A chave do instalador do painel só pode:
#  - vir dos IPs dos painéis (os do SERVIDOR=, from="..."), e
#  - rodar o receber-instalacao.pl, que só instala arquivos assinados pela chave do Painel Self.
# Mesmo quem tiver a chave e invadir o servidor do painel não ganha um shell de root no caixa.
if [ -f receber-instalacao.pl ] && [ -f chave-instalador.pub ]; then
  cp receber-instalacao.pl /opt/painel-self/receber-instalacao.pl
  chown root /opt/painel-self/receber-instalacao.pl 2>/dev/null || true
  chmod 700 /opt/painel-self/receber-instalacao.pl
  ORIGENS=$(grep '^SERVIDOR=' /etc/painel-self/agente.conf | head -n 1 | sed 's/^SERVIDOR=//' | tr -d '\r' | tr ' ' '\n' \
    | sed -n 's|^https\{0,1\}://\([0-9][0-9.]*\)\([:/].*\)\{0,1\}$|\1|p' | sort -u | tr '\n' ',' | sed 's/,$//')
  if [ -n "$ORIGENS" ]; then
    mkdir -p /root/.ssh && chmod 700 /root/.ssh && touch /root/.ssh/authorized_keys
    while read -r tipo blob resto; do
      case "$tipo" in ssh-ed25519|ssh-rsa) ;; *) continue ;; esac
      # Tira a linha antiga desta chave (com ou sem restrição) e põe a restrita.
      grep -vF "$blob" /root/.ssh/authorized_keys > /root/.ssh/authorized_keys.novo || true
      echo "from=\"$ORIGENS\",command=\"/opt/painel-self/receber-instalacao.pl\",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty $tipo $blob painel-self-instalador" >> /root/.ssh/authorized_keys.novo
      cat /root/.ssh/authorized_keys.novo > /root/.ssh/authorized_keys
      rm -f /root/.ssh/authorized_keys.novo
    done < chave-instalador.pub
    chmod 600 /root/.ssh/authorized_keys
    echo "Instalação pelo painel: liberada só a partir de $ORIGENS (e só pacote assinado)."
  else
    echo "AVISO: não achei os IPs dos painéis no SERVIDOR=; a instalação pelo painel fica desligada neste caixa."
  fi
fi

# Acesso à tela do caixa (X) para o usuário do agente. O agente roda como "nobody" e o X só
# aceita quem tem a chave da sessão (arquivo do root): sem isto o xdotool falha com "No protocol
# specified" e o agente não enxerga a janela ativa (senha do fiscal nos PDVs, tara automática).
# Este laço roda como root e dá a permissão só ao usuário local "nobody"; repete a cada 30 s
# porque ela some quando o X reinicia.
cat > /opt/painel-self/liberar-x.sh <<'EOF'
#!/bin/sh
# Painel Self-Checkout: deixa o agente (usuário nobody) ler a janela ativa do caixa.
# Uso: liberar-x.sh        -> repete a cada 30 s
#      liberar-x.sh uma    -> aplica uma vez e sai
while true; do
  linha=$(ps -eo args | grep -E '^[^ ]*/X(org)?( |$)|^X(org)?( |$)' | grep -v grep | head -n 1)
  if [ -n "$linha" ] && command -v xhost >/dev/null 2>&1; then
    disp=$(echo "$linha" | tr ' ' '\n' | grep -E '^:[0-9]+$' | head -n 1)
    auth=$(echo "$linha" | sed -n 's/.* -auth \([^ ]*\).*/\1/p')
    [ -z "$disp" ] && disp=:0
    [ -z "$auth" ] && [ -f /root/.Xauthority ] && auth=/root/.Xauthority
    DISPLAY="$disp" XAUTHORITY="$auth" xhost +SI:localuser:nobody >/dev/null 2>&1
  fi
  [ "$1" = uma ] && exit 0
  sleep 30
done
EOF
chmod 755 /opt/painel-self/liberar-x.sh
command -v xhost >/dev/null 2>&1 || echo "AVISO: xhost não encontrado; o agente não vai enxergar a janela ativa do caixa."
/opt/painel-self/liberar-x.sh uma || true
if su -s /bin/sh nobody -c "DISPLAY=:0 xdotool getactivewindow getwindowname" >/dev/null 2>&1; then
  echo "Tela do caixa: o agente enxerga a janela ativa."
else
  echo "Tela do caixa: o agente AINDA NÃO enxerga a janela ativa (sem sessão gráfica agora?)."
fi

echo "Conferindo o que o agente enxerga nos logs do AcruxPDV:"
if [ "$TIPO" = python ]; then
  cp agente.py /opt/painel-self/agente.py
  chmod 755 /opt/painel-self/agente.py
  PAINEL_CONF=/etc/painel-self/agente.conf python3 /opt/painel-self/agente.py diagnostico 0 || true
  echo
  cp painel-self-agente.service /etc/systemd/system/
  # Laço do acesso ao X (como root), em serviço próprio.
  cat > /etc/systemd/system/painel-self-x.service <<'EOF'
[Unit]
Description=Painel Self-Checkout - acesso do agente a tela do caixa (X)
After=display-manager.service

[Service]
ExecStart=/opt/painel-self/liberar-x.sh
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
  # "Ler balança" do painel (agente 1.28+): o agente roda como nobody e as seriais são
  # root:dialout. Este ajudante (root) só atende o pedido de leitura da balança de conferência.
  cat > /etc/systemd/system/painel-self-balanca.service <<'EOF'
[Unit]
Description=Painel Self-Checkout - leitura da balanca de conferencia (pedido pelo painel)

[Service]
Environment=PAINEL_CONF=/etc/painel-self/agente.conf
ExecStart=/usr/bin/env python3 /opt/painel-self/agente.py ajudante-balanca
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable painel-self-x
  systemctl restart painel-self-x
  systemctl enable painel-self-balanca
  systemctl restart painel-self-balanca
  systemctl enable painel-self-agente
  systemctl restart painel-self-agente
  sleep 3
  systemctl --no-pager status painel-self-agente | head -n 12
  echo
  echo "Logs: journalctl -u painel-self-agente -f"
  exit 0
fi

# ---------------------------------------------------------------- perl (sem systemd)
cp agente.pl /opt/painel-self/agente.pl
chmod 755 /opt/painel-self/agente.pl
PAINEL_CONF=/etc/painel-self/agente.conf perl /opt/painel-self/agente.pl diagnostico 0 || true
echo

LOG=/var/log/painel-self-agente.log
touch "$LOG"
chown nobody:"$GRUPO" "$LOG"

cat > /opt/painel-self/rodar.sh <<'EOF'
#!/bin/sh
# Mantém o agente rodando: se o perl sair, espera 5 s e inicia de novo.
while true; do
  perl /opt/painel-self/agente.pl >> /var/log/painel-self-agente.log 2>&1
  sleep 5
done
EOF
chmod 755 /opt/painel-self/rodar.sh

# "Ler balança" do painel (agente 1.28+): o agente roda como nobody e as seriais são
# root:dialout. Este ajudante (root) só atende o pedido de leitura da balança de conferência.
cat > /opt/painel-self/balanca.sh <<'EOF'
#!/bin/sh
# Mantém o ajudante da balança rodando (como root): se o perl sair, espera 5 s e inicia de novo.
while true; do
  perl /opt/painel-self/agente.pl ajudante-balanca >> /var/log/painel-self-balanca.log 2>&1
  sleep 5
done
EOF
chmod 755 /opt/painel-self/balanca.sh

cat > /opt/painel-self/iniciar.sh <<'EOF'
#!/bin/sh
# Para a instância anterior (se houver) e inicia o agente como "nobody".
pkill -f /opt/painel-self/rodar.sh 2>/dev/null
pkill -f /opt/painel-self/agente.pl 2>/dev/null
pkill -f /opt/painel-self/liberar-x.sh 2>/dev/null
pkill -f /opt/painel-self/balanca.sh 2>/dev/null
sleep 1
# Acesso do agente à tela do caixa (X): laço como root, repete a cada 30 s.
nohup /opt/painel-self/liberar-x.sh >/dev/null 2>&1 &
# Ajudante da balança (root): lê a balança de conferência quando o painel pede.
[ -f /var/log/painel-self-balanca.log ] && tail -n 500 /var/log/painel-self-balanca.log > /var/log/painel-self-balanca.log.tmp && \
  cat /var/log/painel-self-balanca.log.tmp > /var/log/painel-self-balanca.log && rm -f /var/log/painel-self-balanca.log.tmp
nohup /opt/painel-self/balanca.sh >/dev/null 2>&1 &
# Mantém o log pequeno: guarda só as últimas 2000 linhas a cada início.
if [ -f /var/log/painel-self-agente.log ]; then
  tail -n 2000 /var/log/painel-self-agente.log > /var/log/painel-self-agente.log.tmp && \
    cat /var/log/painel-self-agente.log.tmp > /var/log/painel-self-agente.log
  rm -f /var/log/painel-self-agente.log.tmp
fi
nohup su -s /bin/sh nobody -c /opt/painel-self/rodar.sh >/dev/null 2>&1 &
EOF
chmod 755 /opt/painel-self/iniciar.sh

RCLOCAL=/etc/rc.d/rc.local
[ -f "$RCLOCAL" ] || { echo '#!/bin/sh' > "$RCLOCAL"; }
chmod 755 "$RCLOCAL"
# A linha de início precisa ficar ANTES do primeiro "exit" do rc.local (nos caixas Slackware ele
# termina com "exit 0"; o que vier depois nunca roda). Tira a linha de instalações anteriores
# (que ficou depois do exit) e põe de novo no lugar certo.
cp "$RCLOCAL" "$RCLOCAL.antes-painel-self"
awk '
  /# Agente do Painel Self-Checkout/ || /\/opt\/painel-self\/iniciar\.sh/ { next }
  !feito && /^exit([[:space:]]|$)/ {
    print "# Agente do Painel Self-Checkout"
    print "[ -x /opt/painel-self/iniciar.sh ] && /opt/painel-self/iniciar.sh"
    feito = 1
  }
  { print }
  END {
    if (!feito) {
      print "# Agente do Painel Self-Checkout"
      print "[ -x /opt/painel-self/iniciar.sh ] && /opt/painel-self/iniciar.sh"
    }
  }
' "$RCLOCAL.antes-painel-self" > "$RCLOCAL.novo" && cat "$RCLOCAL.novo" > "$RCLOCAL"
rm -f "$RCLOCAL.novo"
chmod 755 "$RCLOCAL"
echo "rc.local: agente inicia no boot (linha $(grep -n 'painel-self/iniciar.sh' "$RCLOCAL" | cut -d: -f1), primeiro exit na linha $(grep -n '^exit' "$RCLOCAL" | head -n 1 | cut -d: -f1))"

/opt/painel-self/iniciar.sh
sleep 4
if pgrep -f /opt/painel-self/agente.pl >/dev/null; then
  echo "Active: active (running) (perl, iniciado pelo rc.local)"
else
  echo "O agente não ficou rodando. Veja $LOG"
fi
if pgrep -f 'agente.pl ajudante-balanca' >/dev/null; then
  echo "Ajudante da balança: rodando (root)"
else
  echo "Ajudante da balança NÃO ficou rodando. Veja /var/log/painel-self-balanca.log"
fi
tail -n 5 "$LOG"
echo
echo "Logs: tail -f $LOG"
