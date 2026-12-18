#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Agente do Painel Self-Checkout para PDVs Linux (AcruxPDV).

Só usa a biblioteca padrão do Python 3 (compatível com Python 3.5 / Ubuntu 16.04 32 bits).

O que ele faz:
  * Lê os logs do AcruxPDV (só leitura) e deduz a situação do caixa:
      - trace_DDMMAA.log  -> estado (livre / em venda / pagamento / fechado),
                             vendas e total do dia, pedido de senha do fiscal,
                             mensagem parada na tela
      - selfcheckout.log  -> divergência de peso na balança
      - app_DDMMAA.log    -> chamado do fiscal, cartão recusado, balança sem responder
      - tef_AAMMDD.txt    -> cartão aprovado e venda que não terminou (tela em R$ 0,00)
  * A cada N segundos envia o estado ao painel (POST /api/agente) e recebe comandos.
  * Abre uma API local (só 127.0.0.1) para outros programas avisarem eventos:
        POST /status       {"status":"em_venda","operador":"Maria"}
        POST /alerta       {"alerta":"ajuda","mensagem":"Cliente chamou"}
        POST /alerta/fim
        GET  /comandos     -> comandos recebidos do painel
        GET  /estado       -> o que o agente está enviando

Linha de comando:
    python3 agente.py                     # roda o agente (serviço)
    python3 agente.py diagnostico [seg]   # só lê os logs e mostra o que deduziu (não envia nada)
    python3 agente.py alerta ajuda "Cliente chamou" | fim | status em_venda | estado

Configuração: /etc/painel-self/agente.conf (ou o arquivo em PAINEL_CONF).
LOJA e PDV, se vazios, são lidos de /c5client/AcruxPDV/AcruxPDV.terminal.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import zlib
from http.server import BaseHTTPRequestHandler, HTTPServer

VERSAO = '1.30.1'
# 1.30.0: vozes do self. Confere /c5client/AcruxPDV/resource (ao iniciar, quando o painel muda as
# vozes e a cada VOZES_A_CADA): faltou ou mudou um arquivo (atualização do AcruxPDV, caixa formatado),
# baixa do painel e o ajudante root grava. Não mexe no PDV normal (MINIMO_PDV fica).
# 1.29.3: a atualização pelo painel também segue com o self parado em "Retire os produtos" há
# SEGUNDOS_RETIRE_LEITURA (o agente só lê logs: trocar o agente não mexe na venda); um pedido mais
# novo do painel substitui o que está esperando. (1.29.1 e 1.29.2 foram só testes da atualização.)
# Versão mínima para o PDV normal (caixa com operador): a última que mudou algo para ele (vendas,
# notas, senha do fiscal, comunicação com o painel). A Saúde dos agentes só marca um PDV normal
# como desatualizado abaixo desta; selfs continuam comparados com a VERSAO. Versão que muda só
# balança/self não mexe aqui. 1.28.10: antes dela o tipo 'pdv' do painel só valia após "Ler balança".
MINIMO_PDV = '1.29.0'
# 1.29.0: o PDV normal também precisa dela para ser atualizado pelo painel.
# Atualização pelo painel (1.29): o agente só instala arquivo assinado com esta chave (RSA, e=65537).
# A chave privada fica só na máquina que gera os pacotes (deploy/assinar-agente.mjs); trocar esta
# linha exige reinstalar pelo instalar-todos.ps1 (o agente confia na chave que já traz).
CHAVE_ATUALIZACAO = 'ba534dabadce2a8c2f8bdf2fff19551734b0bf46357faa8bce9f95bafacc2aecc4010fcc9e63f694246504208a5bf78ea6dddb1348134fe9bfcdf8ef5de5d7b3b370f707ec2fcd59d3bf1ec2d5be3ba10a14cadf8e2485f71c7301e80832c548d65b180ef05c52107dc7b2dbaf2b89f67b5a3c64783b844bf5ab24ee4e017a75d67f574ce49fac2044941c145a765af5c5327509033b34b5757e62be53a77a6cd4d2822a6a755087a415cb30d8d6d1886f9a5b338125015b362fe62850e547e3f36be957308f9f5124e721a2489509d645dca1cd2842eb037e2378eda3bae7a8d5d2243cee55697d299692d250f0ada383c3bf0d64541b8d6ccbd0277d8d0efe75892fcf1305b859571f356ae995fe594c19eb823997903284266c31f4c085216cfc9b29c801aceac6ab14f334bb64cd02a4a25215b8883b4ca469f69fba3a411b0dcc1cef1be2fc10a8a44e79628f3057e6a30a258cbe0721e7d395d2e600146bc00c822a1c3c790f5e6e47396067b86601d04741675bb0e1da3e756270763f'
DESTINO_AGENTE = '/opt/painel-self/agente.py'
ATUALIZACAO_ESPERA = 3600      # espera até 60 min o caixa ficar livre (ou fechado)
ATUALIZACAO_CONFIRMA = 150     # a versão nova tem este tempo para falar com o painel; senão volta
# Zero automático da balança de conferência (1.28.6, só com ZERO_AUTOMATICO=1 no agente.conf):
# zera quando a tara do fim da venda ficou de ZERO_AUTO_MIN_KG a ZERO_AUTO_MAX_KG longe do zero do
# AcruxPDV: mais leve (cliente tirou sacolas do suporte; o alerta pede o botão de zero da torre) ou,
# desde a 1.28.7 a pedido do usuário, mais pesada (risco: objeto esquecido no prato vira o zero).
# Self livre há SEGUNDOS_LIVRE_ZERO_AUTO e a balança ainda no mesmo peso da tara errada.
# 1.28.5 comparava a leitura com 0 e zerou o vazio normal do 1-54 (-0,09 kg = PesoTara): errado.
# Confere a cada ZERO_AUTO_VERIFICAR_A_CADA; no máximo um zero a cada ZERO_AUTO_INTERVALO.
# 1.28.8: mínimo, máximo e a chave geral vêm do painel (Configurações > Balança, config.zeroAuto);
# 1.28.9: também o tempo com o self livre (segundosLivre), que vai ao ajudante junto com o pedido;
# os valores abaixo valem só enquanto nenhum painel mandou.
SEGUNDOS_LIVRE_ZERO_AUTO = 120
ZERO_AUTO_MIN_KG = 0.08
ZERO_AUTO_MAX_KG = 0.20
ZERO_AUTO_VERIFICAR_A_CADA = 300
ZERO_AUTO_INTERVALO = 3600
ZERO_AUTO_ACEITO_KG = 0.01  # depois do "Z" a leitura tem de ficar até 10 g do zero
SEGUNDOS_RETIRE_LEITURA = 120  # Ler balança em "Retire os produtos" parado há 2 min
# Histórico mandado ao painel depois de conectar (recupera o que ele perdeu se esteve desligado).
HISTORICO_DIAS = 30
HISTORICO_A_CADA = 6 * 3600
# PDV normal: as vendas de hoje por operadora (pelas notas) vão ao painel a cada 10 min.
HOJE_A_CADA = 600
CONF_PADRAO = '/etc/painel-self/agente.conf'
PASTA_ACRUX = '/c5client/AcruxPDV'
# Vozes do self (1.30): o AcruxPDV toca resource/<nome>.mp3 no lugar do som embutido quando o arquivo existe.
PASTA_VOZES = PASTA_ACRUX + '/resource'
VOZES_A_CADA = 300          # confere a pasta a cada 5 min
VOZES_LIMITE = 2 * 1024 * 1024  # por arquivo (as vozes têm ~50 KB)
VOZES_MAXIMO = 300          # arquivos numa lista
NOME_VOZ = re.compile(r'^[a-z0-9_]{1,48}\.mp3$')

# Prioridade de cada tipo de alerta (maior primeiro). Igual à do servidor.
PRIORIDADE = {
    'erro': 3,
    'chamado': 2, 'fiscal': 2, 'peso': 2, 'idade': 2, 'ajuda': 2, 'mensagem': 2, 'cancelamento': 2,
    'pagamento': 2, 'pagamento_preso': 2,
    'sem_papel': 1, 'balanca': 1, 'balanca_falha': 1,
}

# Significado das ações (mt:[...]) do AcruxPDV que pedem senha do fiscal.
ACOES_FISCAL = {
    'mtDescontoItem': 'Desconto de item',
    'mtCancelarItem': 'Cancelamento de item',
    'mtCancelarCupom': 'Cancelamento da compra',
    'mtConsultaPreco': 'Consulta de preço',
    'mtTransacaoGerencialTEF': 'Operação de TEF',
}


def ler_conf():
    conf = {
        'SERVIDOR': 'http://192.0.2.129:8080',
        'TOKEN': '',
        'LOJA': '',
        'PDV': '',
        'NOME': '',
        'PORTA_VNC': '5900',
        'PORTA_LOCAL': '8765',
        'INTERVALO': '5',
        # Leitura dos logs do AcruxPDV
        'LER_LOGS_ACRUX': '1',
        'PASTA_LOGS_ACRUX': PASTA_ACRUX + '/log/aplicacao',
        # Tolerâncias antes de virar alerta (segundos)
        'SEGUNDOS_PESO': '15',
        'SEGUNDOS_MENSAGEM': '45',
        'SEGUNDOS_VENDA_PARADA': '300',
        # AcruxPDV reiniciou com cartão aprovado e venda aberta (tef_AAMMDD.txt + app_DDMMAA.log):
        # espera depois do reinício, para o programa abrir e mostrar a tela de novo.
        'SEGUNDOS_TEF_PENDENTE': '20',
        # Balança de conferência: diferença (kg) entre a tara do fim da venda e o zero que a
        # balança vinha usando a partir da qual ela "ficou com peso" (sacola esquecida em cima).
        # (as taras normais variam até ~0,04 kg entre uma venda e outra).
        'LIMITE_TARA_KG': '0.08',
        # Zera sozinho a balança de conferência fora do zero (ver SEGUNDOS_LIVRE_ZERO_AUTO). 0 = desligado.
        'ZERO_AUTOMATICO': '0',
        # Vendas pelo banco local do AcruxPDV (MySQL), só leitura: igual à Redução Z.
        # Usuário, senha e nome do banco ficam só no agente.conf (fora do código e do GitHub).
        'LER_BANCO': '1',
        'BANCO_USUARIO': '',
        'BANCO_SENHA': '',
        'BANCO_NOME': '',
    }
    caminho = os.environ.get('PAINEL_CONF', CONF_PADRAO)
    if os.path.exists(caminho):
        with open(caminho, encoding='utf-8') as f:
            for linha in f:
                linha = linha.strip()
                if not linha or linha.startswith('#') or '=' not in linha:
                    continue
                chave, valor = linha.split('=', 1)
                conf[chave.strip()] = valor.strip().strip('"').strip("'")
    for chave in list(conf):
        if os.environ.get(chave):
            conf[chave] = os.environ[chave]
    completar_loja_pdv(conf)
    return conf


def completar_loja_pdv(conf):
    """Lê NroEmpresa / NroCheckout do AcruxPDV.terminal quando não configurados."""
    if conf['LOJA'] and conf['PDV']:
        return
    texto = ''
    for nome in ('AcruxPDV.info', 'AcruxPDV.terminal'):
        try:
            with open(os.path.join(PASTA_ACRUX, nome), encoding='latin-1') as f:
                texto += f.read() + '\n'
        except OSError:
            pass
    m_loja = re.search(r'NroEmpresa\s*=\s*(\d+)', texto)
    m_pdv = re.search(r'NroCheckout\s*=\s*(\d+)', texto)
    if not conf['LOJA'] and m_loja:
        conf['LOJA'] = str(int(m_loja.group(1)))
    if not conf['PDV'] and m_pdv:
        conf['PDV'] = str(int(m_pdv.group(1)))


def log(msg):
    # Nunca deixar o log derrubar o agente: no systemd a saída pode ser latin-1/ASCII e uma
    # página de erro (ex.: 502 de um proxy) traz caracteres que não cabem nela.
    linha = '%s %s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), msg)
    try:
        sys.stdout.write(linha)
    except UnicodeEncodeError:
        cod = getattr(sys.stdout, 'encoding', None) or 'ascii'
        sys.stdout.write(linha.encode(cod, 'replace').decode(cod))
    try:
        sys.stdout.flush()
    except Exception:
        pass


def numero_br(texto):
    """'12,45' -> 12.45"""
    try:
        return float(texto.replace(',', '.'))
    except ValueError:
        return 0.0


def duracao_curta(segundos):
    """95 -> '1min35s'; 3200 -> '53min'; 40 -> '40s'."""
    s = int(segundos)
    if s < 60:
        return '%ds' % s
    if s < 600:
        return '%dmin%02ds' % (s // 60, s % 60)
    return '%dmin' % (s // 60)


def hora_do_log(linha):
    """'11:27:48.071 ...' -> horário de hoje em segundos (epoch); se não der, agora."""
    try:
        h, m, s = int(linha[0:2]), int(linha[3:5]), int(linha[6:8])
        t = time.localtime()
        return time.mktime((t.tm_year, t.tm_mon, t.tm_mday, h, m, s, 0, 0, -1))
    except (ValueError, OverflowError):
        return time.time()


# ---------------------------------------------------------------- tela do caixa
# O agente só LÊ a janela ativa (senha do fiscal nos PDVs normais). Não aperta tecla nenhuma.


def ambiente_x():
    """DISPLAY e XAUTHORITY da sessão gráfica (lidos do processo do X; o agente roda como root)."""
    disp, auth = ':0', None
    for pid in os.listdir('/proc'):
        if not pid.isdigit():
            continue
        try:
            with open('/proc/%s/cmdline' % pid, 'rb') as f:
                args = [a.decode('utf-8', 'replace') for a in f.read().split(b'\0') if a]
        except OSError:
            continue
        if not args or os.path.basename(args[0]) not in ('Xorg', 'X'):
            continue
        for i, a in enumerate(args):
            if a == '-auth' and i + 1 < len(args):
                auth = args[i + 1]
            elif re.match(r'^:\d+$', a):
                disp = a
        break
    if not auth and os.path.exists('/root/.Xauthority'):
        auth = '/root/.Xauthority'
    env = dict(os.environ, DISPLAY=disp)
    if auth:
        env['XAUTHORITY'] = auth
    return env


def xdotool(*args):
    """Roda o xdotool na sessão do caixa. Devolve (código, saída)."""
    try:
        r = subprocess.run(['xdotool'] + list(args), env=ambiente_x(), stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=5)
        # Nome de janela pode vir em latin-1 (ex.: "Informação" do AcruxPDV).
        try:
            texto = r.stdout.decode('utf-8')
        except UnicodeDecodeError:
            texto = r.stdout.decode('latin-1')
        return r.returncode, texto.strip()
    except (OSError, subprocess.TimeoutExpired) as e:
        return -1, str(e)


def janela_ativa():
    codigo, nome = xdotool('getactivewindow', 'getwindowname')
    return nome if codigo == 0 else None


# PDV normal: a tela em que o caixa pede a senha do fiscal (formulário TfrmAutenticarUsuario do
# AcruxPDV). Reconhecida pelo nome da janela ativa.
JANELA_SENHA_FISCAL = re.compile(r'autentica|senha|supervis|fiscal|autoriza', re.I)


def condicoes_pdv(nome_janela):
    """Alertas de um PDV normal: só o pedido de senha do fiscal (some quando a janela fecha)."""
    if nome_janela and JANELA_SENHA_FISCAL.search(nome_janela):
        return {'fiscal': 'O caixa está pedindo a senha do fiscal'}
    return {}


class NomesOperadores:
    """
    Nome de cada operador(a) pelo código, da tabela de usuários que o AcruxPDV recebe do servidor
    da Acrux: arquivos em cache/input com "tb_usuario.pdv" no cabeçalho e, depois, o conteúdo
    compactado (zlib), linhas "código|NOME COMPLETO|apelido|...". Só lê as duas primeiras colunas
    (as outras têm dados de acesso e não saem daqui). Os arquivos têm nome em ordem de chegada:
    o mais novo vale. Confere arquivos novos a cada 5 min.
    """

    def __init__(self, pasta):
        self.pasta = pasta
        self.nomes = {}
        self.novos = {}         # achados e ainda não confirmados pelo painel (ver Agente.enviar_operadores)
        self.ultimo = ''        # nome do último arquivo de cache/input já conferido
        self.proxima = 0

    def nome(self, codigo):
        if time.time() >= self.proxima:
            self.proxima = time.time() + 300
            try:
                self.atualizar()
            except Exception as e:
                log('Não foi possível ler os nomes dos operadores: %s' % e)
        return self.nomes.get(str(codigo))

    def atualizar(self):
        try:
            novos = sorted(n for n in os.listdir(self.pasta) if n > self.ultimo)
        except OSError:
            return
        for nome in novos:
            caminho = os.path.join(self.pasta, nome)
            try:
                with open(caminho, 'rb') as f:
                    if b'tb_usuario.' not in f.read(120):
                        continue
                    f.seek(0)
                    dados = f.read()
            except OSError:
                continue
            for marca in (b'\x78\x9c', b'\x78\xda', b'\x78\x01'):
                i = dados.find(marca)
                if i < 0:
                    continue
                try:
                    texto = zlib.decompressobj().decompress(dados[i:]).decode('latin-1', 'replace')
                except zlib.error:
                    continue
                for linha in texto.splitlines():
                    partes = linha.split('|', 2)
                    if len(partes) >= 2 and partes[0].isdigit() and partes[1].strip():
                        nome_op = partes[1].strip()[:60]
                        if self.nomes.get(partes[0]) != nome_op:
                            self.nomes[partes[0]] = nome_op
                            self.novos[partes[0]] = nome_op
                break
        if novos:
            self.ultimo = novos[-1]


class Arquivo:
    """Acompanha um arquivo de log que cresce (como tail -f), lidando com troca e truncamento."""

    def __init__(self, caminho):
        self.caminho = caminho
        self.pos = 0
        self.resto = ''

    def ir_para_fim(self):
        try:
            self.pos = os.path.getsize(self.caminho)
        except OSError:
            self.pos = 0

    def linhas_novas(self):
        try:
            tamanho = os.path.getsize(self.caminho)
        except OSError:
            return []
        if tamanho < self.pos:  # arquivo recriado/truncado
            self.pos = 0
            self.resto = ''
        if tamanho == self.pos:
            return []
        with open(self.caminho, 'rb') as f:
            f.seek(self.pos)
            dados = f.read(tamanho - self.pos)
        self.pos = tamanho
        texto = self.resto + dados.decode('latin-1')
        partes = texto.split('\n')
        self.resto = partes.pop()  # última linha pode estar incompleta
        return [p.rstrip('\r') for p in partes]


class LeitorAcrux:
    """
    Deduz a situação do self a partir dos logs do AcruxPDV.

    trace_DDMMAA.log (um por dia), formato:
        000001402 07:05:37.346 Venda.Perf | Itens=3 | ...
        <tab>op:[opPagamento opImprimindoPagamento]
        <tab>mt:[mtDescontoItem]
    selfcheckout.log, formato:
        10:43:21.766 VenderItemApos 15: CodAcesso ... PesoBalanca ...
    """

    ENTRADA = re.compile(r'^\d{9} (\d\d:\d\d:\d\d)\.\d{3} (.*)$')
    SUBTOTAL = re.compile(r'SubTotal=(\d+(?:,\d+)?)')  # ex.: SubTotal=12,45, TotalExpedir=...
    SELF = re.compile(r'^\d\d:\d\d:\d\d\.\d{3} (\w+) (\d+):')

    XML_NNF = re.compile(r'<nNF>(\d+)</nNF>')
    XML_VNF = re.compile(r'<vNF>([\d.]+)</vNF>')
    XML_DHEMI = re.compile(r'<dhEmi>(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)')
    XML_CNF = re.compile(r'<cNF>(\d+)</cNF>')
    XML_DHEMI_TXT = re.compile(r'<dhEmi>([^<]+)</dhEmi>')

    @classmethod
    def chave_venda(cls, xml, nome):
        """
        Chave da venda de uma NFC-e: código numérico (cNF) + emissão (dhEmi) + valor (vNF).
        Quando a nota normal falha e o caixa emite de novo em contingência, os dois arquivos têm
        a mesma chave (número e chave de acesso diferentes). Sem esses campos, vale o arquivo.
        """
        c = cls.XML_CNF.search(xml)
        dh = cls.XML_DHEMI_TXT.search(xml)
        v = cls.XML_VNF.search(xml)
        if c and dh:
            return '%s|%s|%s' % (c.group(1), dh.group(1), v.group(1) if v else '')
        return 'arq|' + nome
    # Código da operadora: 4º número do <infCpl> da nota (loja.pdv.x.OPERADORA.x).
    XML_OPERADORA = re.compile(r'<infCpl>\d+\.\d+\.\d+\.(\d{1,9})\.')
    # Cabeçalho de cada bloco do log fiscal nfe_AAMMDD.log: "11-11-26 07:19:54 Mt=..."
    NFE_CAB = re.compile(r'^(\d\d)-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) ')

    def __init__(self, conf):
        self.pasta = conf['PASTA_LOGS_ACRUX']
        self.limite_peso = float(conf['SEGUNDOS_PESO'])
        self.limite_msg = float(conf['SEGUNDOS_MENSAGEM'])
        self.limite_venda_parada = float(conf['SEGUNDOS_VENDA_PARADA'])
        self.limite_tara = float(conf['LIMITE_TARA_KG'])
        self.limite_tef = float(conf.get('SEGUNDOS_TEF_PENDENTE', '20'))
        self.dia = None
        self.trace = None
        self.tef = None
        self.selfck = Arquivo(os.path.join(self.pasta, 'selfcheckout.log'))
        self.primeira_leitura_selfck = True
        self.app = None
        self.zerar_dia()

    def zerar_dia(self):
        self.ops = set()
        self.mt = ''
        self.vendas = 0
        self.total = 0.0
        self.dialogo_desde = None
        self.peso_desde = None
        # Conferência de peso no pagamento: [fase, desde, kg] (fase 'antes' ou 'apos') ou None
        self.peso_pagto = None
        # Item que não conferiu na balança (ver conferir_peso_item): [desde, diferença em kg]
        self.peso_item = None
        # Balança de conferência (ver acompanhar_tara): o zero que ela vinha usando e, quando a
        # tara ficou com peso, [desde, diferença em kg] até alguém tarar de novo ou outra venda começar.
        self.zero_balanca = None
        self.balanca_com_peso = None
        self.zero_errado = False     # venda começou sobre uma tara com peso: o PesoTara dela não vale
        self.tara_errada = None      # peso da última tara fora do zero (sobrevive à venda seguinte)
        # Taras manuais (código de tara lido pelo fiscal) ainda não enviadas ao painel:
        # [hora em ms, peso, havia o alerta "balança ficou com peso", a balança ficou certa]. Ver registrar_tara.
        self.taras_manuais = []
        self.evento_anterior = None  # último evento do selfcheckout.log (sem as linhas do leitor)
        # PDV normal (sem trace e sem selfcheckout.log): estado pela fila de saída do AcruxPDV
        self.fila_vistos = set()
        self.fila_estado = None      # 'livre' | 'em_venda' | 'fechado'
        self.fila_operador = None
        self.proxima_fila = 0
        self.atividade = None
        # Para caixas sem trace (o AcruxPDV de alguns selfs não grava esse log):
        self.status_selfck = 'livre'
        self.notas = {}           # nNF -> valor das NFC-e autorizadas hoje
        self.cache_nfce = {}      # arquivo -> (mtime, autorizada, nNF, valor, chave da venda)
        self.proxima_varredura_nfce = 0
        self.notas_iniciais = None  # primeira varredura do dia só conta, não muda o estado
        # Situação fiscal: erros de envio e autorizações no log nfe_AAMMDD.log de hoje
        self.erros_nfe = []
        self.proxima_leitura_log_nfe = 0
        # Chamado do fiscal (EnviarAlerta no log da aplicação) e cancelamento de item
        self.chamado_desde = None
        self.cancelamento_desde = None
        # Cartão recusado nesta compra (ExecutarTEF no log da aplicação): [(hora, código)]
        self.recusas = []
        # Taras da balança de conferência que falharam seguidas (TaraBalancaConferencia no log
        # da aplicação) e a hora da última; a próxima tara boa no selfcheckout.log zera.
        self.falhas_tara = 0
        self.falha_tara_em = None
        # TEF (tef_AAMMDD.txt): cupom da transação em curso e, quando o cartão foi aprovado,
        # [hora da aprovação, cupom] até o FinalizaTransacao desse cupom. Se o AcruxPDV trava ou
        # reinicia nesse meio, o self fica em "Pagamento do documento iniciado" com R$ 0,00.
        self.tef_cupom = None
        self.tef_aprovado = None
        self.reinicios = []  # "IniciarProcessos" do AcruxPDV no log da aplicação de hoje (hora do log)
        self.ultimo_mov_venda = time.time()

    def tem_trace(self):
        return os.path.exists(os.path.join(self.pasta, 'trace_%s.log' % self.dia))

    def atualizar(self):
        """Lê o que há de novo nos logs. Retorna True se algo mudou."""
        mudou = False
        hoje = time.strftime('%d%m%y')
        if hoje != self.dia:
            self.dia = hoje
            self.zerar_dia()
            self.trace = Arquivo(os.path.join(self.pasta, 'trace_%s.log' % hoje))
            self.app = Arquivo(os.path.join(self.pasta, 'app_%s.log' % hoje))
            # Reinícios do AcruxPDV que já estão no log (o agente pode ter começado depois).
            for linha in self.app.linhas_novas():
                self.ver_reinicio(linha)
            self.app.ir_para_fim()  # chamados: só os que acontecem daqui em diante
            # TEF: lido desde o começo (o horário vem do log), para achar uma aprovação pendente
            # mesmo depois de o agente reiniciar.
            self.tef = Arquivo(os.path.join(self.pasta, 'tef_%s.txt' % time.strftime('%y%m%d')))
            historico = True  # no início do dia/arquivo, lê tudo só para contar vendas e saber o estado
        else:
            historico = False
        for linha in self.trace.linhas_novas():
            self.linha_trace(linha, historico)
            mudou = True
        if historico:
            # Uma mensagem aberta que já estava no histórico começa a contar agora.
            if self.dialogo_desde is not None:
                self.dialogo_desde = time.time()
        for linha in self.app.linhas_novas():
            self.linha_app(linha)
            mudou = True
        for linha in self.tef.linhas_novas():
            mudou = self.linha_tef(linha) or mudou
        # As notas são lidas em todos os caixas (notas sem autorização); as vendas só saem delas
        # nos caixas sem trace (ver vendas_dia).
        if time.time() >= self.proxima_varredura_nfce:
            self.proxima_varredura_nfce = time.time() + 15
            mudou = self.varrer_nfce() or mudou
        if time.time() >= self.proxima_leitura_log_nfe:
            self.proxima_leitura_log_nfe = time.time() + 30
            self.ler_log_nfe()
        if time.time() >= self.proxima_fila:
            self.proxima_fila = time.time() + 3
            mudou = self.ler_fila() or mudou
        # selfcheckout.log: na primeira leitura só o estado (o peso conta daqui em diante)
        hist_selfck = self.primeira_leitura_selfck
        self.primeira_leitura_selfck = False
        for linha in self.selfck.linhas_novas():
            self.linha_selfck(linha, hist_selfck)
            mudou = True
        return mudou

    TEF_INICIO = re.compile(r'IniciarFuncao \d+ CupomFiscal (\d+)')
    TEF_FIM = re.compile(r'FinalizaTransacao Confirma \d CupomFiscal (\d+)')

    def linha_tef(self, linha):
        """
        Log do TEF (CliSiTef) do AcruxPDV, ex.:
          11:41:09.020: IniciarFuncao 3 CupomFiscal 28147 Valor 103,50 ...
          11:41:18.968: Comando <TAB>3 TipoCampo -1<TAB>RX <- Transacao Aprov.
          11:41:26.530: FinalizaTransacao Confirma 1 CupomFiscal 28147
        Aprovado e sem FinalizaTransacao: o AcruxPDV travou/reiniciou depois de cobrar o cartão.
        Retorna True se mudou algo.
        """
        if len(linha) < 13 or linha[2] != ':' or linha[12] != ':':
            return False
        m = self.TEF_INICIO.search(linha)
        if m:
            self.tef_cupom = m.group(1)
            self.tef_aprovado = None  # transação nova: a anterior já terminou de algum jeito
            return True
        if 'Transacao Aprov' in linha and self.tef_cupom:
            self.tef_aprovado = [hora_do_log(linha), self.tef_cupom]
            return True
        m = self.TEF_FIM.search(linha)
        if m:
            if self.tef_aprovado and self.tef_aprovado[1] == m.group(1):
                self.tef_aprovado = None
            self.tef_cupom = None
            return True
        return False

    def ver_reinicio(self, linha):
        """'14/11/2026 11:45:20<TAB>Information<TAB>AcruxPDV<TAB>...<TAB>IniciarProcessos<TAB>...': o AcruxPDV abriu."""
        campos = linha.split('\t')
        if len(campos) > 6 and campos[2] == 'AcruxPDV' and campos[6] == 'IniciarProcessos' and len(campos[0]) >= 19:
            self.reinicios.append(hora_do_log(campos[0][11:19]))
            del self.reinicios[:-50]

    def linha_app(self, linha):
        """
        O AcruxPDV avisa o monitor do fiscal (protocolo do AcruxMonitor) e registra no
        log da aplicação quando o envio falha, ex.:
          10/11/2026 08:17:13<TAB>Exception<TAB>AcruxPDV<TAB>...<TAB>pdServerTCP<TAB>{...}<TAB>EnviarAlerta<TAB>172.23.1.20: ...
        EnviarAlerta = o self chamou o fiscal; RemoverAlerta = o chamado acabou.
        """
        self.ver_reinicio(linha)
        campos = linha.split('\t')
        if 'EnviarAlerta' in campos:
            if self.chamado_desde is None:
                self.chamado_desde = time.time()
        elif 'RemoverAlerta' in campos:
            self.chamado_desde = None
        if len(campos) < 8:
            return
        # Campos: data hora, nível, AcruxPDV, versão, unidade, guid, método, texto.
        metodo, texto = campos[6], campos[7].strip()
        if metodo == 'ExecutarTEF' and texto.startswith('Retorno'):
            # Só aparece quando o TEF não aprova: "Retorno: 14" (código da recusa) ou
            # "Retorno: Operação cancelada" (o próprio cliente desistiu: não conta).
            if 'cancelad' not in texto.lower():
                self.recusas.append((time.time(), texto.split(':', 1)[-1].strip()[:30]))
                del self.recusas[:-10]
        elif metodo == 'TaraBalancaConferencia':
            # "-1" ou "Falha ao ler o peso na balança -1": a tara do fim da venda não aconteceu.
            self.falhas_tara += 1
            self.falha_tara_em = time.time()

    # ---- PDV normal: abertura/fechamento do caixa, operadora e venda pela fila de saída
    # O AcruxPDV grava cada movimento em cache/output/AAAA-MM-DD/<sequência> (compactado com
    # zlib), com linhas "60|seq|mtOperacao|operador|DDMMAAAAhhmmss|...". Ex.: mtAbrirCaixa,
    # mtCupomFiscal (venda começou), mtFinalizadoraDinheiro (pagou), mtFecharCaixa.
    FILA_OP = re.compile(r'^60\|(\d+)\|(mt\w+)\|(\d*)\|(\d{14})')

    @staticmethod
    def ler_registro_fila(caminho):
        try:
            if os.path.getsize(caminho) > 20000:
                return []  # arquivos grandes são lotes de documentos repetidos, sem operações novas
            with open(caminho, 'rb') as f:
                dados = f.read()
        except OSError:
            return []
        for marca in (b'\x78\x9c', b'\x78\xda', b'\x78\x01'):
            i = dados.find(marca)
            if i >= 0:
                try:
                    texto = zlib.decompressobj().decompress(dados[i:]).decode('latin-1', 'replace')
                    break
                except zlib.error:
                    continue
        else:
            return []
        ops = []
        for linha in texto.splitlines():
            m = LeitorAcrux.FILA_OP.match(linha.strip())
            if m:
                h = m.group(4)  # DDMMAAAAhhmmss -> AAAAMMDDhhmmss (ordena pelo horário e pela sequência)
                ops.append((h[4:8] + h[2:4] + h[0:2] + h[8:], int(m.group(1)), m.group(2), m.group(3)))
        return ops

    def aplicar_op_fila(self, op, operador):
        if op == 'mtAbrirCaixa':
            self.fila_estado, self.fila_operador = 'livre', operador or None
        elif op in ('mtFecharCaixa', 'mtEncerrarTurno'):
            self.fila_estado, self.fila_operador = 'fechado', None
        elif op == 'mtCupomFiscal':
            self.fila_estado = 'em_venda'
            if operador:
                self.fila_operador = operador
        elif op.startswith('mtFinalizadora') or op == 'mtCancelarCupom':
            if self.fila_estado != 'fechado':
                self.fila_estado = 'livre'

    def ler_fila(self):
        """Lê os registros novos da fila de saída de hoje. Retorna True se o estado mudou."""
        base = os.path.join(PASTA_ACRUX, 'cache', 'output')
        hoje = time.strftime('%Y-%m-%d')
        if not os.path.isdir(base):
            return False
        antes = (self.fila_estado, self.fila_operador)
        if self.fila_estado is None:
            # Início: o último estado de um dia anterior (caixa que ficou aberto de um dia para o outro).
            try:
                dias = sorted(d for d in os.listdir(base) if re.match(r'^\d{4}-\d{2}-\d{2}$', d) and d < hoje)
            except OSError:
                dias = []
            if dias:
                pasta = os.path.join(base, dias[-1])
                ops = []
                for nome in sorted(os.listdir(pasta))[-60:]:
                    ops += self.ler_registro_fila(os.path.join(pasta, nome))
                for _, _, op, operador in sorted(ops):
                    self.aplicar_op_fila(op, operador)
            if self.fila_estado is None:
                self.fila_estado = 'fechado'
        pasta = os.path.join(base, hoje)
        try:
            nomes = sorted(n for n in os.listdir(pasta) if n not in self.fila_vistos)
        except OSError:
            nomes = []
        ops = []
        for nome in nomes:
            self.fila_vistos.add(nome)
            ops += self.ler_registro_fila(os.path.join(pasta, nome))
        for _, _, op, operador in sorted(ops):
            self.aplicar_op_fila(op, operador)
        return (self.fila_estado, self.fila_operador) != antes

    def usa_fila(self):
        """PDV normal: sem trace e sem selfcheckout.log, o estado vem da fila de saída."""
        return (not self.tem_trace() and self.fila_estado is not None
                and not os.path.exists(os.path.join(self.pasta, 'selfcheckout.log')))

    def ler_log_nfe(self):
        """Erros de envio da NFC-e hoje (horário de cada um), do log fiscal do AcruxPDV."""
        arq = os.path.join(self.pasta, 'nfe_%s.log' % time.strftime('%y%m%d'))
        erros = []
        t = None
        try:
            with open(arq, encoding='latin-1', errors='replace') as f:
                for linha in f:
                    m = self.NFE_CAB.match(linha)
                    if m:
                        d, mes, a, h, mi, s = (int(x) for x in m.groups())
                        t = time.mktime((2000 + a, mes, d, h, mi, s, 0, 0, -1))
                    elif t is not None and ('Erro na thread de envio' in linha or 'Erro HTTP' in linha):
                        erros.append(t)
        except OSError:
            pass
        self.erros_nfe = erros

    def fiscal(self):
        """
        Notas sem autorização: rascunhos criados DEPOIS da última nota autorizada (os anteriores
        são vendas abandonadas). Junto vão os erros de envio desde então: com pendentes e erros
        ao mesmo tempo, o caixa está vendendo sem conseguir autorizar a NFC-e.
        """
        autorizadas = [c[0] for c in self.cache_nfce.values() if c[1]]
        ultima = max(autorizadas) if autorizadas else 0
        pendentes = [c[0] for c in self.cache_nfce.values() if not c[1] and c[0] > ultima]
        erros = [t for t in self.erros_nfe if t > ultima]
        # Contingência: notas do dia que não foram autorizadas no caixa (nNF=0, sem cStat 100).
        # Cada uma é uma venda concluída (conferido com o contador do AcruxPDV).
        # A mesma venda pode deixar dois arquivos (tentativa normal que falhou + emissão em
        # contingência): conta uma vez pela chave da venda; se uma foi autorizada, não conta.
        venda_aut = {c[4] for c in self.cache_nfce.values() if c[1]}
        nao_aut = {c[4]: c[3] for c in self.cache_nfce.values() if not c[1] and c[4] not in venda_aut}
        return {
            'autorizadas': len(autorizadas),
            'contingencia': len(nao_aut),
            'valorContingencia': round(sum(nao_aut.values()), 2),
            'pendentes': len(pendentes),
            'pendenteDesde': int(min(pendentes) * 1000) if pendentes else None,
            'errosEnvio': len(erros),
            'ultimoErro': int(max(erros) * 1000) if erros else None,
        }

    def varrer_nfce(self):
        """
        Vendas e valor do dia pelas NFC-e autorizadas (para caixas sem trace).
        Cada nota fica em documento/nf-e/gerada/AAAAMMDD/NFCe/<chave>-nfe.xml; a autorizada
        tem <cStat>100</cStat> e o valor total em <vNF>. Rascunhos (nNF=0) não contam.
        """
        pasta = os.path.join(PASTA_ACRUX, 'documento', 'nf-e', 'gerada', time.strftime('%Y%m%d'), 'NFCe')
        try:
            nomes = os.listdir(pasta)
        except OSError:
            return False
        mudou = False
        for nome in nomes:
            if not nome.endswith('-nfe.xml'):
                continue
            caminho = os.path.join(pasta, nome)
            try:
                mtime = os.path.getmtime(caminho)
            except OSError:
                continue
            if self.cache_nfce.get(nome, (None,))[0] == mtime:
                continue
            try:
                with open(caminho, 'rb') as f:
                    xml = f.read().decode('utf-8', 'replace')
            except OSError:
                continue
            autorizada = '<cStat>100</cStat>' in xml
            n = self.XML_NNF.search(xml)
            v = self.XML_VNF.search(xml)
            numero = n.group(1) if n else '0'
            valor = float(v.group(1)) if v else 0.0
            self.cache_nfce[nome] = (mtime, autorizada and numero != '0', numero, valor, self.chave_venda(xml, nome))
            mudou = True
        if mudou:
            notas = {}
            for _, ok, numero, valor, _venda in self.cache_nfce.values():
                if ok:
                    notas[numero] = valor  # mesma nota em dois arquivos conta uma vez
            if self.notas_iniciais is not None and len(notas) > len(self.notas):
                self.status_selfck = 'livre'  # nota nova autorizada: a venda terminou
            self.notas = notas
            self.notas_iniciais = True
        return mudou

    def linha_trace(self, linha, historico):
        m = self.ENTRADA.match(linha)
        if m:
            texto = m.group(2)
            self.atividade = time.time()
            if texto.startswith('CreateForm frmMessageDlg'):
                self.dialogo_desde = time.time()
            elif texto.startswith('CloseForm frmMessageDlg'):
                self.dialogo_desde = None
            elif texto.startswith('Venda.Perf'):
                self.vendas += 1
                self.recusas = []  # a venda terminou: as recusas eram dela
            elif texto.startswith('RegistrarTroco.ValoresCupomCorrente'):
                s = self.SUBTOTAL.search(texto)
                if s:
                    self.total += numero_br(s.group(1))
            return
        limpa = linha.strip()
        if limpa.startswith('op:['):
            self.ops = set(limpa[4:].rstrip(']').split())
            if 'opAutenticacao' not in self.ops:
                self.mt = ''
        elif limpa.startswith('mt:['):
            self.mt = limpa[4:].rstrip(']').strip()

    def linha_selfck(self, linha, historico=False):
        m = self.SELF.match(linha)
        if not m:
            return
        evento, passo = m.group(1), int(m.group(2))
        # Estado da venda (usado quando o caixa não grava o trace)
        if evento.startswith(('VenderItem', 'Pagamento', 'VendaCancelar', 'TaraBalanca')):
            self.ultimo_mov_venda = hora_do_log(linha)
        if evento == 'VenderItemApos':
            self.status_selfck = 'em_venda'
        elif evento == 'PagamentoAntes' or (evento == 'PagamentoApos' and passo == 1):
            self.status_selfck = 'pagamento'
        elif evento == 'TaraBalancaConferencia' or (evento == 'PagamentoApos' and passo >= 2):
            self.status_selfck = 'livre'
        anterior = self.evento_anterior
        if evento != 'LeitorOptico':
            self.evento_anterior = evento
        if historico:
            return
        agora = time.time()
        # Compra terminou (pagou, cancelou a venda ou tarou no fim): as recusas do cartão eram dela.
        if (evento == 'TaraBalancaConferencia' or (evento == 'PagamentoApos' and passo >= 2)
                or (evento.startswith('VendaCancelar') and not evento.startswith('VendaCancelarItem'))):
            self.recusas = []
        if evento == 'TaraBalancaConferencia':
            v = dict((k, numero_br(x)) for k, x in self.VALOR_LOG.findall(linha.split(':', 3)[-1]))
            if v.get('PesoBalanca') is not None and v['PesoBalanca'] > -999:
                self.falhas_tara = 0  # tara boa: a balança voltou a responder
            self.registrar_tara(anterior, linha, agora)
        # Cancelamento de item: no self exige o fiscal. Passo 4 encerra; a venda seguir também.
        if evento == 'VendaCancelarItemAntes':
            if passo >= 4:
                self.cancelamento_desde = None
            elif self.cancelamento_desde is None:
                self.cancelamento_desde = agora
        elif evento in ('VenderItemApos', 'PagamentoAntes', 'TaraBalancaConferencia'):
            self.cancelamento_desde = None
        # Chamado do fiscal: se o cliente voltou a usar o caixa, o atendimento terminou.
        if (self.chamado_desde is not None and agora - self.chamado_desde > 5 and
                ((evento == 'VenderItemApos' and passo == 0) or evento in ('PagamentoAntes', 'TaraBalancaConferencia'))):
            self.chamado_desde = None
        # Dedução pelos logs: nos passos 15/16 o self espera o peso da balança bater
        # (leitor suspenso, peso fora da tolerância); o passo 17 encerra a espera.
        if evento == 'VenderItemApos' and passo in (15, 16):
            if self.peso_desde is None:
                self.peso_desde = time.time()
        elif (evento == 'VenderItemApos' and passo in (0, 17)) or evento.startswith('Pagamento'):
            self.peso_desde = None
        self.conferir_peso_item(evento, passo, linha, agora)
        self.conferir_peso_pagamento(evento, passo, linha, agora)
        self.acompanhar_tara(evento, linha, agora)
        if evento == 'TaraBalancaConferencia' and self.taras_manuais and self.taras_manuais[-1][0] == int(agora * 1000):
            # [hora, peso, havia o alerta, a balança ficou certa depois desta tara]
            self.taras_manuais[-1].append(self.balanca_com_peso is None)

    def registrar_tara(self, anterior, linha, agora):
        """
        Separa a tara manual da automática. No fim da venda o AcruxPDV tara sozinho, logo depois
        do pagamento (ou do cancelamento da venda). Uma tara sem pagamento/cancelamento logo antes
        foi pedida pelo fiscal com o código de tara no leitor do self (pelo teclado ou pelo VNC o
        AcruxPDV não aceita). O log não diferencia mais que isso: não há linha do leitor antes.
        Chamada antes de acompanhar_tara, para saber se havia o alerta "balança ficou com peso".
        """
        if anterior and (anterior.startswith(('Pagamento', 'VendaCancelar'))):
            return
        v = dict((k, numero_br(x)) for k, x in self.VALOR_LOG.findall(linha.split(':', 3)[-1]))
        peso = v.get('PesoBalanca')
        if peso is None or peso <= -999:
            peso = None
        tinha_alerta = self.balanca_com_peso is not None
        self.taras_manuais.append([int(agora * 1000), peso, tinha_alerta])
        del self.taras_manuais[:-50]

    def acompanhar_tara(self, evento, linha, agora):
        """
        Balança de conferência que ficou com peso depois da tara (sacola esquecida em cima).

        A balança vazia quase nunca marca 0: tem um desvio próprio (ex.: -0,145 kg), que o AcruxPDV
        guarda como zero e mostra em cada linha da venda (PesoTara). No fim da venda ele tara de
        novo (TaraBalancaConferencia, PesoBalanca = o novo zero). Se esse novo zero se afastar do
        anterior mais que LIMITE_TARA_KG, a tara foi feita com peso em cima e a próxima venda
        começa errada: vira o alerta "balanca" até alguém tarar com a balança vazia (o fiscal passa
        o código de tara) ou outra venda começar. Comparar com 0 dava alarme em quase toda venda.
        """
        v = dict((k, numero_br(x)) for k, x in self.VALOR_LOG.findall(linha.split(':', 3)[-1]))
        if evento == 'TaraBalancaConferencia':
            peso = v.get('PesoBalanca')
            if peso is None or peso <= -999:
                return  # leitura instável: não decide nada
            if self.zero_balanca is None:
                self.zero_balanca = peso  # primeira tara vista: vira a referência
                return
            dif = peso - self.zero_balanca
            self.zero_errado = False
            b = self.balanca_com_peso
            fora = abs(dif) >= self.limite_tara - 1e-9
            if fora and self.tara_errada is not None and abs(peso - self.tara_errada) < self.limite_tara / 2:
                # Duas taras seguidas no mesmo valor fora do zero, com ou sem venda no meio: o zero
                # da balança mudou de verdade e o AcruxPDV já vende com ele (24-5 em 15/11: zero
                # -1,545 kg a tarde toda, 23 alertas "mais leve" com as vendas normais). Vira a referência.
                self.balanca_com_peso = None
                self.zero_balanca = peso
                self.tara_errada = None
            elif fora:
                self.balanca_com_peso = [b[0] if b else agora, dif, peso]
                self.tara_errada = peso
            else:
                self.balanca_com_peso = None
                self.zero_balanca = peso  # tara boa: acompanha o desvio lento da balança
                self.tara_errada = None
            return
        if evento == 'VenderItemApos' and self.balanca_com_peso is not None:
            # Outra venda começou com a balança ainda com peso: o aviso já não ajuda, mas o zero
            # desta venda é a tara errada e não pode virar referência até a próxima tara.
            self.balanca_com_peso = None
            self.zero_errado = True
        if 'PesoTara' in v and v['PesoTara'] > -999 and self.balanca_com_peso is None and not self.zero_errado:
            self.zero_balanca = v['PesoTara']

    VALOR_LOG = re.compile(r'(\w+) (-?\d+(?:,\d+)?)')

    def conferir_peso_item(self, evento, passo, linha, agora):
        """
        Item com peso fora da tolerância (selfcheckout.log). Caminho normal de um item:
          0 (leu o código) -> 1/2/3 (espera o peso mudar) -> 7 ou 8 (mudou) -> 12/13/14 (confere).
        Quando não confere, o AcruxPDV para com "Aguarde pela operadora, 0,202 Kg":
          11: CodAcesso ... PesoBalanca 0,705 UltimoPesoTotal 0,015 ... TentativaLeitura 16
          14: PesoTolerancia 0,099 PesoBalanca 0,69 PesoCadastro 0,488   (diferença 0,202)
        e só segue quando alguém resolve: aí vêm 15, 16 e 17 no mesmo segundo (visto em 14/11/2026:
        5 s, 18 s, e um que nunca seguiu). A espera de verdade é entre o 14 e o 15; por isso o
        alerta conta daqui (o "peso_desde" dos passos 15/16 quase nunca dura). Avisa depois de
        2 x SEGUNDOS_PESO (mínimo 30 s). 15/16/17, o próximo item, o pagamento ou o fim/cancelamento da venda encerram.
        """
        if evento == 'VenderItemApos' and passo == 14:
            v = dict((k, numero_br(x)) for k, x in self.VALOR_LOG.findall(linha.split(':', 3)[-1]))
            if all(k in v for k in ('PesoBalanca', 'PesoCadastro', 'PesoTolerancia')) and v['PesoBalanca'] > -999:
                dif = v['PesoBalanca'] - v['PesoCadastro']
                if abs(dif) > v['PesoTolerancia'] + 1e-9:
                    self.peso_item = [self.peso_item[0] if self.peso_item else agora, dif]
        elif ((evento == 'VenderItemApos' and passo in (0, 7, 8, 15, 16, 17))
              or evento.startswith(('Pagamento', 'VendaCancelar', 'TaraBalanca'))):
            self.peso_item = None

    def conferir_peso_pagamento(self, evento, passo, linha, agora):
        """
        Balança de conferência no pagamento (selfcheckout.log):
          PagamentoAntes 4: PesoBalanca 2,85 UltimoPesoTotal 5 Tolerancia 0,05
            -> antes de pagar, peso diferente do que foi registrado: o AcruxPDV trava com
               "Aguarde pela operadora, -2,150 Kg" (alguém tirou ou pôs coisa na balança).
          PagamentoApos 1: PesoBalanca 0,025 PesoTara -0,01 PesoLiquido 0,035 PesoTolerancia 0,02
            -> depois de pagar, espera a balança ficar vazia (repete a cada 2s). PagamentoApos 2
               com CodAcesso = o operador liberou; TaraBalancaConferencia = terminou.
        PesoBalanca -1000 = leitura instável (balança mexendo), não muda nada.
        """
        v = dict((k, numero_br(x)) for k, x in self.VALOR_LOG.findall(linha.split(':', 3)[-1]))
        if evento == 'PagamentoAntes' and passo >= 4 and 'UltimoPesoTotal' in v:
            dif = v.get('PesoBalanca', 0) - v['UltimoPesoTotal']
            if v.get('PesoBalanca', 0) > -999 and abs(dif) > v.get('Tolerancia', 0.05) + 1e-9:
                if not self.peso_pagto or self.peso_pagto[0] != 'antes':
                    self.peso_pagto = ['antes', agora, dif]
                self.peso_pagto[2] = dif
            else:
                self.peso_pagto = None
        elif evento == 'PagamentoApos' and passo == 1 and 'PesoLiquido' in v:
            if v.get('PesoBalanca', 0) <= -999:
                return
            liq = v['PesoLiquido']
            if abs(liq) > v.get('PesoTolerancia', 0.02) + 1e-9:
                if not self.peso_pagto or self.peso_pagto[0] != 'apos':
                    self.peso_pagto = ['apos', agora, liq]
                self.peso_pagto[2] = liq
            else:
                self.peso_pagto = None
        elif (evento == 'PagamentoApos' and passo >= 2) or evento in ('TaraBalancaConferencia', 'VenderItemApos') \
                or evento.startswith('VendaCancelar'):
            self.peso_pagto = None

    # ---- resultado
    def vendas_dia(self):
        return self.vendas if self.tem_trace() else len(self.notas)

    def total_dia(self):
        """Total em R$ do dia: pelo trace ou, sem ele, pela soma das NFC-e autorizadas."""
        return round(self.total if self.tem_trace() else sum(self.notas.values()), 2)

    def status(self):
        if self.usa_fila():
            return self.fila_estado
        if not self.tem_trace():
            # Venda abandonada/cancelada nem sempre deixa marca no log: parada há muito tempo = livre.
            if self.status_selfck != 'livre' and time.time() - self.ultimo_mov_venda > self.limite_venda_parada:
                self.status_selfck = 'livre'
            return self.status_selfck
        o = self.ops
        if 'opPagamento' in o or 'opImprimindoPagamento' in o:
            return 'pagamento'
        if 'opVendaAberta' in o:
            return 'em_venda'
        if 'opCaixaFechado' in o:
            return 'fechado'
        return 'livre'

    def condicoes(self):
        """Alertas ativos agora: {tipo: mensagem}."""
        agora = time.time()
        c = {}
        if self.chamado_desde is not None:
            if agora - self.chamado_desde > 600:  # sem sinal de fim em 10 min: encerra
                self.chamado_desde = None
            else:
                c['chamado'] = 'O self pediu atendimento do fiscal'
        if self.cancelamento_desde is not None and agora - self.cancelamento_desde > 900:
            self.cancelamento_desde = None  # 15 min sem fim (o mais longo visto foi 22 min): não segura para sempre
        if self.cancelamento_desde is not None:
            c['cancelamento'] = 'Cliente cancelando um item (precisa do fiscal)'
        if 'opAutenticacao' in self.ops:
            c['fiscal'] = ACOES_FISCAL.get(self.mt, 'O caixa está pedindo a senha do fiscal')
        if self.peso_desde is not None and agora - self.peso_desde >= self.limite_peso:
            c['peso'] = 'Peso na balança diferente do esperado há %ds' % (agora - self.peso_desde)
        if self.peso_item and agora - self.peso_item[0] > 900:
            self.peso_item = None  # 15 min sem próximo item nem fim da venda: não segura para sempre
        # Espera igual à da balança que não esvazia: com 15 s piscava em quem resolve sozinho (18-20 s).
        if self.peso_item and agora - self.peso_item[0] >= max(30, 2 * self.limite_peso):
            c['peso'] = 'Peso do item diferente do cadastro (%s kg) há %ds: aguarda o fiscal' % (
                ('%+.3f' % self.peso_item[1]).replace('.', ','), agora - self.peso_item[0])
        if self.peso_pagto and agora - self.peso_pagto[1] > 900:
            self.peso_pagto = None  # 15 min sem sinal de fim: não segura o alerta para sempre
        if self.peso_pagto:
            fase, desde, kg = self.peso_pagto
            kg_txt = ('%.3f' % kg).replace('.', ',')
            if fase == 'antes':
                # O AcruxPDV já travou e pede o operador: avisa na hora.
                c['peso'] = 'Peso diferente no pagamento (%s kg): aguarda o fiscal' % kg_txt
            elif agora - desde >= max(30, 2 * self.limite_peso):
                c['peso'] = 'Balança não esvaziou após o pagamento (%s kg) há %ds' % (kg_txt, agora - desde)
        if self.dialogo_desde is not None and agora - self.dialogo_desde >= self.limite_msg:
            c['mensagem'] = 'Mensagem aberta na tela há %ds sem resposta' % (agora - self.dialogo_desde)
        if self.balanca_com_peso and agora - self.balanca_com_peso[0] > 1800:
            self.balanca_com_peso = None  # 30 min sem tara nem venda: não segura o aviso para sempre
        if self.balanca_com_peso:
            dif = self.balanca_com_peso[1]
            if dif < 0:
                # Mais leve que o zero: o cliente tirou muitas sacolas do suporte que fica em cima da
                # balança (todas as lojas menos a 24). A próxima venda para pedindo o fiscal.
                # Reiniciar a balança ou o self não zera (testado em 1-56 e 22-12): só o botão da torre.
                c['balanca'] = ('A balança ficou %s kg mais leve depois da venda: no caixa, aperte 2 vezes o botão 1 '
                                'da torre da balança de conferência (senão a próxima venda vai parar pedindo o fiscal)'
                                % ('%.3f' % -dif).replace('.', ','))
            else:
                kg = ('%+.3f' % dif).replace('.', ',')
                c['balanca'] = 'A tara do fim da venda ficou com %s kg: tare com a balança vazia (código de tara)' % kg
        # Cartão recusado de novo na mesma compra: o cliente está travado no self.
        # 10 min sem outra recusa nem fim de venda: o cliente já foi embora.
        if self.recusas and agora - self.recusas[-1][0] > 600:
            self.recusas = []
        if len(self.recusas) >= 2:
            c['pagamento'] = 'Cartão recusado %d vezes nesta compra (código %s)' % (len(self.recusas), self.recusas[-1][1])
        # Cartão aprovado e a venda não terminou: o self fica em "Pagamento do documento iniciado"
        # com R$ 0,00 até alguém clicar OK e apertar Espaço. 3 h sem fim: não segura para sempre.
        if self.tef_aprovado and agora - self.tef_aprovado[0] > 3 * 3600:
            self.tef_aprovado = None
        # Só depois de o AcruxPDV reiniciar: aprovação demorada sem reinício é comum (impressão,
        # nota) e resolve sozinha; com reinício o self não sai do R$ 0,00 sem alguém (em 14 dias,
        # 7 casos em 29 selfs, parados de 3,5 a 78 min). Espera curta para a tela voltar.
        # Conta do primeiro reinício depois da aprovação (o fiscal às vezes reinicia de novo).
        reinicio = self.tef_aprovado and next((r for r in self.reinicios if r > self.tef_aprovado[0]), None)
        if reinicio and agora - reinicio >= self.limite_tef:
            c['pagamento_preso'] = ('O caixa reiniciou com o cartão já aprovado (há %s): no self, clique OK '
                                    'e aperte Espaço' % duracao_curta(agora - self.tef_aprovado[0]))
        # Balança de conferência sem responder em taras seguidas: a próxima venda começa sem tara.
        if self.falhas_tara and agora - self.falha_tara_em > 1800:
            self.falhas_tara = 0
        if self.falhas_tara >= 2:
            c['balanca_falha'] = ('A balança de conferência não respondeu em %d taras seguidas: '
                                  'confira a balança e o cabo (se continuar, chame a TI)' % self.falhas_tara)
        return c


class Agente:
    def __init__(self, conf):
        self.conf = conf
        self.trava = threading.Lock()
        self.situacao = {'status': 'livre', 'operador': None, 'vendasHoje': 0, 'totalHoje': 0}
        self.alerta_manual = None      # vindo da API local
        self.condicoes = {}            # vindas dos logs
        self.reconhecidos = set()      # condições já liberadas no painel (até sumirem)
        self.comandos = []
        self.conectado = False
        self.acordar = threading.Event()
        self.leitor = None
        # O ajudante voltou esta versão depois de uma atualização que não falou com o painel (1.29):
        # manda o motivo ao painel.
        self.atualizacao = None
        try:
            revertido = os.path.join(DIR_BALANCA, 'revertido')
            if not os.path.islink(revertido) and os.path.isfile(revertido):
                with open(revertido) as f:
                    r = json.loads(f.read(1024))
                os.unlink(revertido)
                if isinstance(r, dict) and isinstance(r.get('pedido'), int):
                    self.atualizacao = {'pedido': r['pedido'], 'estado': 'revertido', 'texto': str(r.get('texto'))[:200]}
                    log('Atualização desfeita pelo ajudante: %s' % self.atualizacao['texto'])
        except (OSError, ValueError):
            pass
        if conf['LER_LOGS_ACRUX'] == '1':
            if os.path.isdir(conf['PASTA_LOGS_ACRUX']):
                self.leitor = LeitorAcrux(conf)
            else:
                log('Pasta de logs do AcruxPDV não encontrada: %s (seguindo sem ler logs)' % conf['PASTA_LOGS_ACRUX'])

    def alerta_atual(self):
        candidatos = []
        if self.alerta_manual:
            candidatos.append((self.alerta_manual['alerta'], self.alerta_manual.get('mensagem', '')))
        for tipo, msg in self.condicoes.items():
            if tipo not in self.reconhecidos:
                candidatos.append((tipo, msg))
        if not candidatos:
            return None
        tipo, msg = max(candidatos, key=lambda c: PRIORIDADE.get(c[0], 1))
        return {'alerta': tipo, 'mensagem': msg}

    def payload(self):
        with self.trava:
            corpo = dict(self.situacao)
            corpo.update({
                'loja': int(self.conf['LOJA']),
                'pdv': int(self.conf['PDV']),
                'nome': self.conf['NOME'] or None,
                'versao': VERSAO,
                'portaVnc': int(self.conf['PORTA_VNC']),
                'alerta': self.alerta_atual(),
            })
            # Taras manuais ainda não confirmadas pelo painel principal (o painel ignora repetidas).
            corpo['taras'] = [{'t': t[0], 'kg': t[1], 'comAlerta': t[2], 'ok': t[3] if len(t) > 3 else None}
                              for t in getattr(self, 'taras_pendentes', [])]
            # Resposta ao "Ler balança" do painel (agente 1.28+), uma vez.
            corpo['leituraBalanca'] = getattr(self, 'leitura_balanca', None)
            # Zero automático feito (1.28.5): vai até um painel receber.
            corpo['zeroAutomatico'] = getattr(self, 'zero_automatico', None)
            # Atualização pedida pelo painel (1.29): esperando, instalando, erro ou revertido.
            corpo['atualizacao'] = getattr(self, 'atualizacao', None)
            # Vozes do self (1.30): ok, restaurando, restaurado, erro, desligado ou sem_ajudante.
            corpo['vozes'] = getattr(self, 'vozes', None)
            return corpo

    def servidores(self):
        # SERVIDOR pode ter vários endereços separados por espaço ou vírgula:
        # o primeiro é o principal; os outros (ex.: teste) recebem uma cópia.
        return [s.rstrip('/') for s in self.conf['SERVIDOR'].replace(',', ' ').split() if s]

    def enviar(self):
        corpo = self.payload()
        dados = json.dumps(corpo).encode('utf-8')
        if not hasattr(self, 'conectados'):
            self.conectados = {}
        for i, base in enumerate(self.servidores()):
            # Secundário com espera curta: se estiver desligado, não atrasa o principal.
            try:
                ok = self.enviar_para(base, dados, 8 if i == 0 else 3)
            except Exception as e:  # um painel com problema não pode parar o envio aos outros
                log('Erro enviando ao painel %s: %r' % (base, e))
                ok = False
            if i == 0:
                self.conectado = ok
                if ok and corpo['taras']:
                    # O principal recebeu: tira da fila as que foram (pode ter chegado outra no meio).
                    enviadas = set(t['t'] for t in corpo['taras'])
                    with self.trava:
                        self.taras_pendentes = [t for t in self.taras_pendentes if t[0] not in enviadas]
        # A resposta da leitura foi neste envio (aos painéis no ar): não repete. Pedido novo: lê
        # agora (só com o self livre) e manda já no próximo envio.
        with self.trava:
            if corpo.get('leituraBalanca') is self.leitura_balanca_atual():
                self.leitura_balanca = None
            if corpo.get('zeroAutomatico') is not None and corpo['zeroAutomatico'] is getattr(self, 'zero_automatico', None) \
                    and any(self.conectados.get(b) for b in self.servidores()):
                self.zero_automatico = None
            pedido, self.pedido_balanca = getattr(self, 'pedido_balanca', None), None
        if pedido:
            threading.Thread(target=self.atender_balanca, args=pedido, daemon=True).start()
        # Atualização (1.29): avisa o ajudante que esta versão fala com o painel (senão ele volta
        # a anterior) e começa uma atualização pedida, uma por vez.
        if not getattr(self, 'confirmou', False) and any(self.conectados.get(b) for b in self.servidores()):
            self.confirmou = confirmar_versao()
        with self.trava:
            atualizar = getattr(self, 'pedido_atualizacao', None)
            if atualizar and getattr(self, 'atualizando', False):
                atualizar = None
            elif atualizar:
                self.pedido_atualizacao = None
                self.atualizando = True
        if atualizar:
            threading.Thread(target=self.atualizar_agente, args=(atualizar,), daemon=True).start()
        # 1.28.10: este bloco tinha ido parar no atender_balanca (1.28.0 a 1.28.9) e só rodava
        # depois de um "Ler balança": o tipo do caixa e o zeroAuto do painel não eram aplicados.
        # Configuração vinda do painel (tipo do caixa): vale a do principal; se ele não
        # respondeu, a do primeiro que respondeu. Sem resposta de nenhum, fica como estava.
        config_de = getattr(self, 'config_de', {})
        for base in self.servidores():
            if self.conectados.get(base) and base in config_de:
                # Tipo do caixa no cadastro do painel: 'self' ou 'pdv' (PDV normal, com operador).
                tipo = 'pdv' if (config_de[base] or {}).get('tipo') == 'pdv' else 'self'
                if tipo != getattr(self, 'tipo_caixa', 'self'):
                    log('Tipo do caixa no painel: %s' % ('PDV normal (sem alertas de self)' if tipo == 'pdv' else 'self-checkout'))
                self.tipo_caixa = tipo
                break
        # Zero automático (1.28.8): do principal se ele mandou; senão do primeiro painel que mandou
        # (o da produção só manda depois de atualizado).
        for base in self.servidores():
            z = (config_de.get(base) or {}).get('zeroAuto') if self.conectados.get(base) else None
            if isinstance(z, dict):
                try:
                    minimo, maximo = float(z['minKg']), float(z['maxKg'])
                except (KeyError, TypeError, ValueError):
                    continue
                if not 0.02 <= minimo < maximo <= 1.0:
                    continue
                try:
                    livre = min(max(int(z.get('segundosLivre', SEGUNDOS_LIVRE_ZERO_AUTO)), 30), 3600)
                except (TypeError, ValueError):
                    livre = SEGUNDOS_LIVRE_ZERO_AUTO
                novo = (z.get('ligado') is not False, round(minimo, 3), round(maximo, 3), livre)
                if novo != getattr(self, 'zero_auto_painel', None):
                    log('Zero automático pelo painel %s: %s, %d a %d g, livre há %d s' % (
                        base, 'ligado' if novo[0] else 'desligado', novo[1] * 1000, novo[2] * 1000, livre))
                self.zero_auto_painel = novo
                break
        # Vozes (1.30): vale a do principal; se ele não mandou (painel sem a 1.30), a do primeiro que
        # mandou. Confere a pasta quando a versão das vozes muda e a cada VOZES_A_CADA.
        if getattr(self, 'tipo_caixa', 'self') == 'self':
            for base in self.servidores():
                v = (config_de.get(base) or {}).get('vozes') if self.conectados.get(base) else None
                if not isinstance(v, dict):
                    continue
                if v.get('ligado') is not True:
                    if (getattr(self, 'vozes', None) or {}).get('estado') != 'desligado':
                        log('Vozes: desligadas no painel %s' % base)
                    with self.trava:
                        self.vozes = {'estado': 'desligado', 'versao': None, 'faltando': 0,
                                      'texto': 'restauração das vozes desligada no painel', 'em': int(time.time() * 1000)}
                    break
                versao = str(v.get('versao') or '')
                if not re.match(r'^[0-9a-f]{16}$', versao):
                    break
                with self.trava:
                    hora = time.time() >= getattr(self, 'vozes_proxima', 0) or versao != getattr(self, 'vozes_versao', None) \
                        or (getattr(self, 'vozes', None) or {}).get('estado') == 'desligado'
                    if hora and not getattr(self, 'vozes_conferindo', False):
                        self.vozes_conferindo = True
                        self.vozes_versao = versao
                        self.vozes_proxima = time.time() + VOZES_A_CADA
                    else:
                        hora = False
                if hora:
                    threading.Thread(target=self.conferir_vozes, args=(base,), daemon=True).start()
                break

    def conferir_vozes(self, base):
        """
        Vozes do self (1.30): baixa do painel a lista de vozes desta loja, confere cada arquivo da pasta
        resource do AcruxPDV (sha256) e, se faltar ou mudar algum, baixa só esses (conferindo sha256 e
        MP3) e passa ao ajudante root, que confere de novo e grava. O AcruxPDV pega na próxima fala.
        """
        def situacao(estado, texto, faltando=0, versao=None):
            with self.trava:
                anterior = getattr(self, 'vozes', None) or {}
                self.vozes = {'estado': estado, 'versao': versao, 'faltando': faltando, 'texto': texto,
                              'em': int(time.time() * 1000)}
            if anterior.get('estado') != estado or anterior.get('texto') != texto:
                log('Vozes: %s (%s)' % (estado, texto))
            self.acordar.set()
        try:
            cab = {'Authorization': 'Bearer ' + self.conf['TOKEN']}
            req = urllib.request.Request(base + '/api/agente/vozes?loja=%s&pdv=%s' % (self.conf['LOJA'], self.conf['PDV']), headers=cab)
            with urllib.request.urlopen(req, timeout=30) as resp:
                m = json.loads(resp.read(1024 * 1024).decode('utf-8'))
            if not m.get('ligado'):
                return situacao('desligado', 'restauração das vozes desligada no painel')
            versao = str(m.get('versao') or '')
            lista = validar_lista_vozes(m.get('arquivos'))
            if lista is None or not re.match(r'^[0-9a-f]{16}$', versao):
                return situacao('erro', 'lista de vozes inválida vinda do painel')
            faltam = [a for a in lista if sha256_voz(os.path.join(PASTA_VOZES, a['nome'])) != a['sha256']]
            if not faltam:
                return situacao('ok', '%s conferidas' % qtd_vozes(len(lista)), 0, versao)
            raiz = os.geteuid() == 0
            if not raiz and (not os.path.isdir(DIR_BALANCA) or os.path.islink(DIR_BALANCA)):
                return situacao('sem_ajudante', 'faltam %d vozes, mas o ajudante root não está rodando (reinstale o agente)'
                                % len(faltam), len(faltam), versao)
            situacao('restaurando', 'baixando %d de %s' % (len(faltam), qtd_vozes(len(lista))), len(faltam), versao)
            baixados = []
            for a in faltam:
                req = urllib.request.Request(base + '/api/agente/vozes/arquivo/%s?loja=%s&pdv=%s' % (a['fonte'], self.conf['LOJA'], self.conf['PDV']), headers=cab)
                with urllib.request.urlopen(req, timeout=30) as resp:
                    dados = resp.read(VOZES_LIMITE + 1)
                if len(dados) > VOZES_LIMITE or hashlib.sha256(dados).hexdigest() != a['sha256'] or not parece_mp3(dados):
                    return situacao('erro', 'a voz %s baixada não confere (sha256/MP3)' % a['fonte'], len(faltam), versao)
                baixados.append((a['nome'], a['sha256'], dados))
            if raiz:
                r = gravar_vozes(baixados)
            else:
                pasta = os.path.join(DIR_BALANCA, 'vozes')
                if os.path.islink(pasta):
                    return situacao('erro', '%s é um link' % pasta, len(faltam), versao)
                if not os.path.isdir(pasta):
                    os.mkdir(pasta, 0o700)
                for nome in os.listdir(pasta):
                    os.unlink(os.path.join(pasta, nome))
                for nome, sha, dados in baixados:
                    with open(os.path.join(pasta, nome), 'wb') as f:
                        f.write(dados)
                tmp = os.path.join(DIR_BALANCA, 'vozes.lista.tmp')
                with open(tmp, 'w') as f:
                    f.write(''.join('%s %s\n' % (nome, sha) for nome, sha, _ in baixados))
                os.rename(tmp, os.path.join(DIR_BALANCA, 'vozes.lista'))
                r = pedir_ao_ajudante(int(time.time() * 1000) % 10 ** 15, espera=60, modo='V')
            if not r.get('ok'):
                return situacao('erro', r.get('texto') or 'o ajudante não gravou as vozes', len(faltam), versao)
            ainda = [a for a in lista if sha256_voz(os.path.join(PASTA_VOZES, a['nome'])) != a['sha256']]
            if ainda:
                return situacao('erro', 'gravou, mas %d vozes ainda não conferem' % len(ainda), len(ainda), versao)
            situacao('restaurado', '%s (%s)' % (qtd_vozes(len(faltam), 'gravada'), ', '.join(a['nome'] for a in faltam[:3])
                                                                   + (' e mais %d' % (len(faltam) - 3) if len(faltam) > 3 else '')),
                     0, versao)
        except Exception as e:
            situacao('erro', 'falhou: %s' % str(e)[:150], (getattr(self, 'vozes', None) or {}).get('faltando', 0))
            # Tenta de novo em 2 min (não espera os 10 min).
            with self.trava:
                self.vozes_proxima = time.time() + 120
        finally:
            with self.trava:
                self.vozes_conferindo = False

    def atender_balanca(self, pedido, zerar=False):
        try:
            r = self.ler_balanca_agora(pedido, zerar)
        except Exception as e:
            r = {'texto': 'Erro ao ler a balança: %s' % str(e)[:100]}
        r['pedido'] = pedido
        log('Leitura da balança pedida pelo painel: %s%s' % (r.get('texto'), ' (%s)' % r['porta'] if r.get('porta') else ''))
        with self.trava:
            self.leitura_balanca = r
        self.acordar.set()  # responde já

    def enviar_para(self, base, dados, espera):
        req = urllib.request.Request(base + '/api/agente', data=dados, method='POST', headers={
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + self.conf['TOKEN'],
        })
        antes = self.conectados.get(base, False)
        try:
            with urllib.request.urlopen(req, timeout=espera) as resp:
                resposta = json.loads(resp.read().decode('utf-8'))
            if not antes:
                log('Conectado ao painel %s como %s' % (base, resposta.get('id')))
            self.conectados[base] = True
            if not hasattr(self, 'config_de'):
                self.config_de = {}
            self.config_de[base] = resposta.get('config') or {}
            for cmd in resposta.get('comandos', []):
                self.tratar_comando(cmd, base)
            self.talvez_enviar_historico(base)
            self.talvez_enviar_operadores(base)
            return True
        except urllib.error.HTTPError as e:
            corpo = e.read().decode('utf-8', 'replace')[:200].replace('\n', ' ')
            if antes or base not in self.conectados:
                log('Painel %s recusou (%s): %s' % (base, e.code, corpo))
        except Exception as e:  # rede fora, servidor desligado etc.
            if antes or base not in self.conectados:
                log('Sem conexão com o painel %s: %s' % (base, e))
        self.conectados[base] = False
        return False

    def talvez_enviar_operadores(self, base):
        """
        Manda ao painel os nomes de operadoras achados no cache (só código e nome): o painel junta
        os de todos os caixas, porque só os PDVs da loja 1 têm a tabela inteira. Só o principal
        confirma; numa falha, tenta de novo daqui a 10 min. Um envio por vez, numa thread.
        """
        ops = getattr(self, 'operadores', None)
        if base != self.servidores()[0] or not ops or not ops.novos or getattr(self, 'enviando_operadores', False):
            return
        if time.time() < getattr(self, 'operadores_tentar_em', 0):
            return
        self.enviando_operadores = True
        threading.Thread(target=self.enviar_operadores, args=(base, dict(ops.novos)), daemon=True).start()

    def enviar_operadores(self, base, nomes):
        try:
            corpo = {'loja': int(self.conf['LOJA']), 'pdv': int(self.conf['PDV']), 'versao': VERSAO, 'nomes': nomes}
            req = urllib.request.Request(base + '/api/agente/operadores', data=json.dumps(corpo).encode('utf-8'),
                                         method='POST', headers={'Content-Type': 'application/json',
                                                                 'Authorization': 'Bearer ' + self.conf['TOKEN']})
            with urllib.request.urlopen(req, timeout=30) as resp:
                r = json.loads(resp.read().decode('utf-8'))
            for codigo, nome in nomes.items():
                if self.operadores.novos.get(codigo) == nome:
                    del self.operadores.novos[codigo]
            log('Nomes de operadoras enviados ao painel: %d (%s novos lá)' % (len(nomes), r.get('novos')))
        except Exception as e:
            log('Não foi possível enviar os nomes das operadoras: %s (tenta de novo em 10 min)' % e)
            self.operadores_tentar_em = time.time() + 600
        finally:
            self.enviando_operadores = False

    def talvez_enviar_historico(self, base):
        """
        Depois de conectar, manda o histórico dos últimos 30 dias (uma vez por início do agente)
        e, a cada 6 horas, o dos últimos 2 dias. O painel junta sem duplicar.
        Roda numa thread separada para não atrasar o envio do estado.
        """
        if not hasattr(self, 'historico_em'):
            self.historico_em = {}        # base -> quando enviou (ou tentou) pela última vez
            self.historico_pendente = {}  # base -> dias a reenviar depois de uma falha
        if not hasattr(self, 'hoje_em'):
            self.hoje_em = {}  # base -> quando mandou só o dia de hoje (PDV normal)
        ultimo = self.historico_em.get(base)
        if ultimo is not None and time.time() - ultimo < HISTORICO_A_CADA:
            # PDV normal: só o dia de hoje, para o painel ter as vendas por operadora do dia todo.
            if getattr(self, 'tipo_caixa', 'self') == 'pdv' and time.time() - self.hoje_em.get(base, 0) >= HOJE_A_CADA:
                self.hoje_em[base] = time.time()
                threading.Thread(target=self.enviar_historico, args=(base, 0), daemon=True).start()
            return
        self.hoje_em[base] = time.time()
        dias = self.historico_pendente.pop(base, HISTORICO_DIAS if ultimo is None else 2)
        self.historico_em[base] = time.time()
        threading.Thread(target=self.enviar_historico, args=(base, dias), daemon=True).start()

    def enviar_historico(self, base, dias):
        try:
            corpo = {
                'loja': int(self.conf['LOJA']), 'pdv': int(self.conf['PDV']), 'versao': VERSAO,
                'dias': ler_historico(self.conf, dias),
            }
            req = urllib.request.Request(base + '/api/agente/historico', data=json.dumps(corpo).encode('utf-8'),
                                         method='POST', headers={'Content-Type': 'application/json',
                                                                 'Authorization': 'Bearer ' + self.conf['TOKEN']})
            with urllib.request.urlopen(req, timeout=30) as resp:
                r = json.loads(resp.read().decode('utf-8'))
            log('Histórico (%d dias) enviado a %s: %s dia(s) de vendas atualizados, %s chamado(s) recuperado(s)' % (
                dias, base, r.get('diasVendas'), r.get('chamados')))
        except Exception as e:
            log('Não foi possível enviar o histórico a %s: %s (tenta de novo em 10 min)' % (base, e))
            # Daqui a ~10 minutos, tenta de novo com o mesmo número de dias.
            self.historico_pendente[base] = dias
            self.historico_em[base] = time.time() - HISTORICO_A_CADA + 600

    def leitura_balanca_atual(self):
        return getattr(self, 'leitura_balanca', None)

    def atualizar_agente(self, p):
        """
        Atualização pedida pelo painel (1.29): espera o caixa ficar livre (ou fechado), baixa o
        agente do painel que pediu, confere sha256, assinatura, versão e sintaxe, e passa ao
        ajudante (root), que confere tudo de novo, troca o arquivo e reinicia o agente. Se a versão
        nova não falar com o painel em ATUALIZACAO_CONFIRMA segundos, o ajudante volta a anterior.
        """
        def situacao(estado, texto):
            with self.trava:
                self.atualizacao = {'pedido': p['pedido'], 'estado': estado, 'texto': texto}
            self.acordar.set()
            log('Atualização para %s: %s (%s)' % (p['versao'], estado, texto))
        try:
            if os.geteuid() == 0 or not os.path.isdir(DIR_BALANCA):
                return situacao('erro', 'sem o ajudante root neste caixa: atualize pelo instalar-todos.ps1')
            fim = time.time() + ATUALIZACAO_ESPERA
            while True:
                st = self.situacao.get('status')
                # Parado em "Retire os produtos" há 2 min (1.29.3) conta como livre: o AcruxPDV só
                # espera a balança esvaziar, e o agente só lê os logs (a venda não muda).
                pp = self.leitor.peso_pagto if self.leitor else None
                retire = bool(pp) and pp[0] == 'apos' and time.time() - pp[1] >= SEGUNDOS_RETIRE_LEITURA
                if st in ('livre', 'fechado') or retire:
                    break
                # Pedido mais novo do painel (1.29.3): este desiste e o novo começa no próximo envio.
                novo = getattr(self, 'pedido_atualizacao', None)
                if novo and novo['pedido'] != p['pedido']:
                    return situacao('erro', 'substituído por um pedido mais novo')
                if time.time() > fim:
                    return situacao('erro', 'o caixa não ficou livre em %d min' % (ATUALIZACAO_ESPERA // 60))
                if (self.atualizacao or {}).get('estado') != 'esperando' or self.atualizacao.get('pedido') != p['pedido']:
                    situacao('esperando', 'esperando o caixa ficar livre (ou parado em Retire os produtos há 2 min)')
                time.sleep(5)
            situacao('instalando', 'baixando a versão %s' % p['versao'])
            req = urllib.request.Request(p['base'] + '/api/agente/arquivo/agente.py',
                                         headers={'Authorization': 'Bearer ' + self.conf['TOKEN']})
            with urllib.request.urlopen(req, timeout=30) as resp:
                r = json.loads(resp.read(4 * 1024 * 1024).decode('utf-8'))
            dados = base64.b64decode(r.get('conteudo') or '')
            erro = conferir_agente(dados, r.get('assinatura'), p['sha256'], p['versao'])
            if erro:
                return situacao('erro', erro)
            for nome, conteudo in (('novo.py', dados), ('novo.sig', str(r['assinatura']).encode('ascii'))):
                tmp = os.path.join(DIR_BALANCA, nome + '.tmp')
                with open(tmp, 'wb') as f:
                    f.write(conteudo)
                os.rename(tmp, os.path.join(DIR_BALANCA, nome))
            situacao('instalando', 'instalando a versão %s' % p['versao'])
            r = pedir_ao_ajudante(p['pedido'], espera=60, modo='U', sha256=p['sha256'])
            if not r.get('ok'):
                return situacao('erro', r.get('texto') or 'o ajudante não instalou')
            # O ajudante reinicia o agente em seguida: a versão nova é quem avisa o painel.
            situacao('instalando', 'reiniciando o agente na versão %s' % p['versao'])
        except Exception as e:
            situacao('erro', 'falhou: %s' % str(e)[:150])
        finally:
            with self.trava:
                self.atualizando = False

    def ler_balanca_agora(self, pedido, zerar=False):
        """
        "Ler balança" pedido pelo painel: uma leitura, só com o self livre. Devolve {kg, texto, porta}
        (kg só quando leu um peso). O agente roda como nobody e as seriais são root:dialout: quem lê
        é o ajudante (agente.py ajudante-balanca, como root). Rodando como root, lê direto.
        """
        if not self.leitor:
            return {'texto': 'O agente não está lendo os logs do AcruxPDV neste caixa'}
        # "Retire os produtos" parado há 2 min (1.28.4): o AcruxPDV só repete a leitura a cada 2 s
        # esperando a balança esvaziar, então dá para ler. Zerar continua só com o self livre.
        p = self.leitor.peso_pagto
        retire = bool(p) and p[0] == 'apos' and time.time() - p[1] >= SEGUNDOS_RETIRE_LEITURA
        if self.situacao.get('status') != 'livre' and (zerar or not retire):
            return {'texto': 'O self não está livre: leia com ele livre ou parado em Retire os produtos há 2 min'}
        if os.geteuid() == 0:
            if not hasattr(self, 'cache_balanca'):
                self.cache_balanca = {}
            if zerar:
                return zerar_balanca_porta(self.conf, self.cache_balanca)
            return ler_balanca_porta(self.conf, self.cache_balanca)
        return pedir_ao_ajudante(pedido, zerar)

    def tratar_comando(self, cmd, base=None):
        log('Comando do painel: %s (%s)' % (cmd.get('acao'), cmd.get('usuario')))
        with self.trava:
            # Atualizar o agente (1.29): baixa deste mesmo painel, com o caixa livre.
            if cmd.get('acao') == 'atualizar_agente' and base and str(cmd.get('pedido', '')).isdigit() \
                    and cmd.get('arquivo') == 'agente.py' and re.match(r'^[0-9a-f]{64}$', str(cmd.get('sha256', ''))) \
                    and re.match(r'^\d+\.\d+\.\d+$', str(cmd.get('versao', ''))):
                self.pedido_atualizacao = {'pedido': int(cmd['pedido']), 'versao': cmd['versao'],
                                           'sha256': cmd['sha256'], 'base': base}
            # Ler ou zerar a balança (o zero manda o "Z" antes da leitura).
            if cmd.get('acao') in ('ler_balanca', 'zerar_balanca') and str(cmd.get('pedido', '')).isdigit():
                self.pedido_balanca = (int(cmd['pedido']), cmd.get('acao') == 'zerar_balanca')
            if cmd.get('acao') == 'liberar':
                # O fiscal liberou: não reabrir o mesmo alerta enquanto a condição continuar.
                self.alerta_manual = None
                self.reconhecidos |= set(self.condicoes)
            cmd['recebidoEm'] = int(time.time() * 1000)
            self.comandos.append(cmd)
            self.comandos = self.comandos[-50:]

    def ler_logs(self):
        if not self.leitor:
            return
        try:
            self.leitor.atualizar()
        except Exception as e:
            log('Erro lendo logs do AcruxPDV: %s' % e)
            return
        pdv_normal = getattr(self, 'tipo_caixa', 'self') == 'pdv'
        # PDV normal: a tela de senha do fiscal só aparece como janela (não há log dela).
        # Lida fora da trava (o xdotool pode levar um instante), no máximo a cada 2 s.
        if pdv_normal and time.time() - getattr(self, 'janela_lida_em', 0) >= 2:
            self.janela_lida_em = time.time()
            self.janela_pdv = janela_ativa()
        # A operadora do turno (código do AcruxPDV), vazia com o caixa fechado. O nome vem da tabela
        # de usuários do AcruxPDV (fora da trava: a primeira leitura pode levar um instante).
        # Vem da fila de saída em todos os caixas (no self, o usuário do self), mesmo quando o estado
        # sai do selfcheckout.log ou do trace: antes só ia quando o estado vinha da fila.
        operador = None
        op = self.leitor.fila_operador
        tem_fila = self.leitor.fila_estado is not None
        if tem_fila:
            if not hasattr(self, 'operadores'):
                self.operadores = NomesOperadores(os.path.join(PASTA_ACRUX, 'cache', 'input'))
            nome_op = self.operadores.nome(op or '')  # também confere a tabela com o caixa fechado
            if op and self.leitor.fila_estado != 'fechado':
                operador = nome_op or ('Op. %s' % op)
        with self.trava:
            antes = (self.situacao.get('status'), self.alerta_atual())
            self.situacao['status'] = self.leitor.status()
            if tem_fila:
                self.situacao['operador'] = operador
            banco = self.vendas_banco_hoje()
            if banco:
                self.situacao['vendasHoje'], self.situacao['totalHoje'] = banco
                self.situacao['fonteVendas'] = 'banco'
            else:
                self.situacao['vendasHoje'] = self.leitor.vendas_dia()
                self.situacao['totalHoje'] = self.leitor.total_dia()
                self.situacao['fonteVendas'] = None
            self.situacao['fiscal'] = self.leitor.fiscal()
            # PDV normal: só a senha do fiscal vira alerta. Peso, mensagem aberta e chamado são
            # situações de self; num PDV com operador virariam alertas falsos.
            self.condicoes = condicoes_pdv(getattr(self, 'janela_pdv', None)) if pdv_normal else self.leitor.condicoes()
            self.reconhecidos &= set(self.condicoes)  # condição sumiu: pode alertar de novo
            nova_tara = bool(self.leitor.taras_manuais) and not pdv_normal
            if self.leitor.taras_manuais:
                if not pdv_normal:
                    self.taras_pendentes = (getattr(self, 'taras_pendentes', []) + self.leitor.taras_manuais)[-50:]
                self.leitor.taras_manuais = []
            depois = (self.situacao['status'], self.alerta_atual())
        if nova_tara:
            log('Tara manual na balança: %s' % self.taras_pendentes[-1])
            self.acordar.set()
        if (antes[0], (antes[1] or {}).get('alerta')) != (depois[0], (depois[1] or {}).get('alerta')):
            self.acordar.set()  # mudou algo importante: envia já

    def vendas_banco_hoje(self):
        """Vendas de hoje pelo banco do AcruxPDV, relidas a cada 30 s (None se não responder)."""
        agora = time.time()
        if agora >= getattr(self, 'proximo_banco', 0):
            self.proximo_banco = agora + 30
            self.banco_hoje = vendas_banco(self.conf, time.strftime('%Y-%m-%d'))
        return getattr(self, 'banco_hoje', None)

    def laco_logs(self):
        while True:
            self.ler_logs()
            try:
                self.verificar_zero_auto()
            except Exception as e:
                log('Erro no zero automático: %s' % e)
            time.sleep(1)

    def verificar_zero_auto(self):
        """Zero automático (1.28.5): decide quando conferir; quem lê e zera é o ajudante (root)."""
        if self.conf.get('ZERO_AUTOMATICO') != '1' or not self.leitor or getattr(self, 'tipo_caixa', 'self') != 'self':
            return
        agora = time.time()
        if self.situacao.get('status') != 'livre':
            self.livre_desde = None
            return
        if getattr(self, 'livre_desde', None) is None:
            self.livre_desde = agora
        if getattr(self, 'zero_auto_rodando', False):
            return
        if agora < getattr(self, 'proximo_zero_auto', 0):
            return
        # Só com o alerta da tara (mais leve ou mais pesada) de pé, dentro da faixa do painel.
        ligado, minimo, maximo, livre = getattr(self, 'zero_auto_painel',
                                                (True, ZERO_AUTO_MIN_KG, ZERO_AUTO_MAX_KG, SEGUNDOS_LIVRE_ZERO_AUTO))
        if agora - self.livre_desde < livre:
            return
        b = self.leitor.balanca_com_peso
        if not ligado or not b or not minimo <= round(abs(b[1]), 3) <= maximo:
            return
        self.proximo_zero_auto = agora + ZERO_AUTO_VERIFICAR_A_CADA
        self.zero_auto_rodando = True
        threading.Thread(target=self.fazer_zero_auto, args=(b[2], b[1], livre), daemon=True).start()

    def fazer_zero_auto(self, esperado, dif, livre=SEGUNDOS_LIVRE_ZERO_AUTO):
        try:
            log('Zero automático: tara ficou %+.3f kg do zero (balança em %.3f kg); conferindo' % (dif, esperado))
            if os.geteuid() == 0:
                if not hasattr(self, 'cache_balanca'):
                    self.cache_balanca = {}
                r = zero_automatico(self.conf, self.cache_balanca, esperado, livre)
            else:
                r = pedir_ao_ajudante(int(time.time()), modo='A', espera=45, esperado=esperado, livre=livre)
            kg = r.get('kg')
            # 1.28.11: só vale se a leitura depois do "Z" ficou no zero. No 17-9 (17/11) a balança
            # ignorou o comando (0,045 -> 0,045 kg) e o alerta foi fechado como resolvido.
            aceito = r.get('zerou') and kg is not None and abs(kg) <= ZERO_AUTO_ACEITO_KG
            if r.get('zerou') and not aceito:
                self.proximo_zero_auto = time.time() + ZERO_AUTO_INTERVALO  # não insiste: fica o alerta
                log('Zero automático: a balança não aceitou o zero (%s -> %s); o alerta continua'
                    % (r.get('kgAntes'), r.get('texto')))
                with self.trava:
                    self.zero_automatico = {'id': int(time.time()), 'kgAntes': r.get('kgAntes'), 'kg': kg,
                                            'texto': r.get('texto'), 'porta': r.get('porta'), 'aceito': False}
                self.acordar.set()
            elif aceito:
                self.proximo_zero_auto = time.time() + ZERO_AUTO_INTERVALO
                log('Zero automático da balança: %s -> %s' % (r.get('kgAntes'), r.get('texto')))
                # Resolveu o "mais leve": a próxima tara recomeça a referência.
                self.leitor.balanca_com_peso = None
                self.leitor.zero_balanca = None
                self.leitor.tara_errada = None
                with self.trava:
                    self.zero_automatico = {'id': int(time.time()), 'kgAntes': r.get('kgAntes'), 'kg': kg,
                                            'texto': r.get('texto'), 'porta': r.get('porta'), 'aceito': True}
                self.acordar.set()
            else:
                log('Zero automático: %s' % r.get('texto'))
        finally:
            self.zero_auto_rodando = False

    def laco(self):
        intervalo = float(self.conf['INTERVALO'])
        while True:
            self.enviar()
            self.acordar.wait(intervalo)
            self.acordar.clear()

    # chamados pela API local: mudam o estado e enviam na hora
    def atualizar(self, dados):
        with self.trava:
            for k in ('status', 'operador', 'vendasHoje', 'totalHoje'):
                if k in dados:
                    self.situacao[k] = dados[k]
        self.acordar.set()

    def abrir_alerta(self, tipo, mensagem=''):
        with self.trava:
            self.alerta_manual = {'alerta': tipo or 'ajuda', 'mensagem': mensagem or ''}
        log('Alerta aberto: %s %s' % (tipo, mensagem or ''))
        self.acordar.set()

    def fechar_alerta(self):
        with self.trava:
            self.alerta_manual = None
        log('Alerta fechado')
        self.acordar.set()


def criar_handler(agente):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def responder(self, codigo, obj):
            corpo = json.dumps(obj, ensure_ascii=False).encode('utf-8')
            self.send_response(codigo)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(corpo)))
            self.end_headers()
            self.wfile.write(corpo)

        def corpo(self):
            n = int(self.headers.get('Content-Length') or 0)
            if not n:
                return {}
            try:
                return json.loads(self.rfile.read(n).decode('utf-8'))
            except ValueError:
                return {}

        def do_POST(self):
            dados = self.corpo()
            if self.path == '/status':
                agente.atualizar(dados)
            elif self.path == '/alerta':
                agente.abrir_alerta(dados.get('alerta'), dados.get('mensagem'))
            elif self.path == '/alerta/fim':
                agente.fechar_alerta()
            else:
                return self.responder(404, {'erro': 'rota desconhecida'})
            self.responder(200, {'ok': True})

        def do_GET(self):
            if self.path == '/comandos':
                with agente.trava:
                    lista, agente.comandos = agente.comandos, []
                return self.responder(200, lista)
            if self.path == '/estado':
                return self.responder(200, dict(agente.payload(), conectado=agente.conectado,
                                                 condicoes=agente.condicoes))
            self.responder(404, {'erro': 'rota desconhecida'})

    return Handler


# ---------------------------------------------------------------- peso da balança de conferência
# O AcruxPDV só lê a balança de conferência quando precisa (item, pagamento, tara); com o self
# livre a porta fica quieta e dá para perguntar o peso direto (protocolo Toledo: ENQ ->
# STX "+000,335" ETX ou STX "0000,000" ETX, em kg; "III,III" = instável). A balança comum ele consulta sem parar: essa
# porta nunca é tocada. Só com o self livre; para se uma venda começar.
RESPOSTA_CONFERENCIA = re.compile(br'\x02([+-]?)([0-9I]{3,4}),([0-9I]{3})\x03')
NAO_E_BALANCA = re.compile(r'print|impress|pinpad|gertec|ingenico|verifone|pax|bematech|epson|elgin|daruma|'
                           r'sweda|datalogic|magellan|scanner|leitor|honeywell|zebra|metrologic|symbol', re.I)


def pid_acrux():
    for p in os.listdir('/proc'):
        if p.isdigit():
            try:
                with open('/proc/%s/cmdline' % p, 'rb') as f:
                    if f.read().split(b'\0')[0].endswith(b'/AcruxPDV'):
                        return p
            except OSError:
                pass
    return None


def tx_seriais():
    """/proc/tty/driver/serial: {'/dev/ttyS5': bytes enviados}."""
    tx = {}
    try:
        with open('/proc/tty/driver/serial') as f:
            for linha in f:
                m = re.match(r'(\d+): .*\btx:(\d+)', linha)
                if m:
                    tx['/dev/ttyS%s' % m.group(1)] = int(m.group(2))
    except OSError:
        pass
    return tx


def descricao_usb(porta):
    base = os.path.realpath('/sys/class/tty/%s/device/..' % os.path.basename(porta))
    partes = []
    for n in ('manufacturer', 'product'):
        try:
            with open(os.path.join(base, n)) as f:
                partes.append(f.read().strip())
        except OSError:
            pass
    return ' '.join(partes)


def perguntar_peso(porta, espera=0.8):
    """Manda ENQ e devolve a resposta crua (b'' se ninguém respondeu). Não muda a configuração da porta."""
    import select
    fd = os.open(porta, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    try:
        os.write(fd, b'\x05')
        resp, fim = b'', time.time() + espera
        while time.time() < fim:
            if select.select([fd], [], [], 0.1)[0]:
                resp += os.read(fd, 64)
                if resp.endswith(b'\x03'):
                    break
        return resp
    finally:
        os.close(fd)


def kg_conferencia(resp):
    m = RESPOSTA_CONFERENCIA.search(resp)
    if not m:
        return None
    if 'I' in (m.group(2) + m.group(3)).decode():
        return 'instável'
    return ('%s%d,%s kg' % ('-' if m.group(1) == b'-' else '', int(m.group(2)), m.group(3).decode()))


def self_livre(conf):
    try:
        r = urllib.request.urlopen('http://127.0.0.1:%s/estado' % conf['PORTA_LOCAL'], timeout=3)
        return json.loads(r.read().decode('utf-8')).get('status') == 'livre'
    except Exception:
        leitor = LeitorAcrux(conf)
        leitor.atualizar()
        return leitor.status() == 'livre'


def achar_porta_conferencia(conf):
    """Porta configurada (PORTA_BALANCA_CONFERENCIA) ou a que responder no formato da conferência."""
    if conf.get('PORTA_BALANCA_CONFERENCIA'):
        return conf['PORTA_BALANCA_CONFERENCIA'], 'configurada'
    pid = pid_acrux()
    if not pid:
        return None, 'AcruxPDV não está aberto'
    portas = []
    for fd in os.listdir('/proc/%s/fd' % pid):
        try:
            alvo = os.path.realpath('/proc/%s/fd/%s' % (pid, fd))
        except OSError:
            continue
        if re.match(r'/dev/tty(S|USB|ACM)\d+$', alvo) and alvo not in portas:
            portas.append(alvo)
    antes = tx_seriais()
    time.sleep(1.5)
    depois = tx_seriais()
    for porta in sorted(portas):
        if depois.get(porta, 0) != antes.get(porta, 0):
            continue  # em uso contínuo pelo AcruxPDV (balança comum): nunca perguntar
        if not porta.startswith('/dev/ttyS') and NAO_E_BALANCA.search(descricao_usb(porta)):
            continue  # impressora, pinpad, leitor
        # Às vezes a primeira pergunta fica sem resposta: até 3 tentativas por porta.
        for _ in range(3):
            try:
                if kg_conferencia(perguntar_peso(porta)) is not None:
                    return porta, 'achada'
            except OSError:
                break
            time.sleep(0.3)
    return None, 'nenhuma porta respondeu como balança de conferência (portas do AcruxPDV: %s)' % (
        ', '.join(portas) or '-')


# "Ler balança" (agente 1.28+): o agente (nobody) deixa o número do pedido em DIR_BALANCA/pedido e o
# ajudante (root) responde em DIR_BALANCA/resposta (JSON). O ajudante não recebe nada além desse
# número e só faz esta leitura.
DIR_BALANCA = '/var/run/painel-self'


def ler_balanca_porta(conf, cache):
    """Lê a balança de conferência (precisa de root). A porta achada fica em cache; se parar de
    responder, procura de novo uma vez."""
    for _ in range(2):
        guardada = cache.get('porta')
        porta, como = (guardada, 'guardada') if guardada else achar_porta_conferencia(conf)
        if not porta:
            return {'texto': 'Balança de conferência: %s' % como}
        for _ in range(3):
            try:
                kg = kg_conferencia(perguntar_peso(porta))
            except OSError:
                kg = None
            if kg is not None:
                cache['porta'] = porta
                if kg == 'instável':
                    return {'porta': porta, 'texto': 'Peso instável: espere o prato parar e leia de novo'}
                return {'porta': porta, 'kg': float(kg[:-3].replace(',', '.')), 'texto': kg}
            time.sleep(0.3)
        if not guardada:
            return {'porta': porta, 'texto': 'A balança de conferência não respondeu (%s)' % porta}
        cache.pop('porta', None)  # a guardada não respondeu: procura de novo (uma vez)
    return {'texto': 'A balança de conferência não respondeu'}


def zerar_balanca_porta(conf, cache):
    """
    "Zerar balança" (agente 1.28.2+, como root): só com uma leitura estável antes; manda o comando "Z"
    do dispositivo de conferência Toledo (manual, 7.2: "Z" (5AH) zera o dispositivo, para qualquer
    valor dentro da capacidade) e lê de novo. Devolve a leitura depois, com zerou=True.
    """
    # Nunca com compra passando (1.28.3): o próprio ajudante confere o self livre e desiste se uma
    # venda começar entre a leitura e o "Z" (linha nova no selfcheckout.log).
    log_self = Arquivo(os.path.join(conf['PASTA_LOGS_ACRUX'], 'selfcheckout.log'))
    log_self.ir_para_fim()
    if not self_livre(conf):
        return {'texto': 'Não zerei: o self não está livre (compra passando)'}
    antes = ler_balanca_porta(conf, cache)
    if antes.get('kg') is None:
        return dict(antes, texto='Não zerei: %s' % antes.get('texto'))
    porta = antes['porta']
    if any(re.search(r'^\S+ (VenderItem|Pagamento|VendaCancelar|Tara)', l) for l in log_self.linhas_novas()):
        return {'porta': porta, 'texto': 'Não zerei: o self começou a ser usado'}
    try:
        fd = os.open(porta, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            os.write(fd, b'Z')
        finally:
            os.close(fd)
    except OSError as e:
        return {'porta': porta, 'texto': 'Não zerei: não abri %s (%s)' % (porta, e)}
    time.sleep(1.5)
    for _ in range(5):
        r = ler_balanca_porta(conf, cache)
        if r.get('kg') is not None:
            return dict(r, zerou=True)
        time.sleep(1)
    return {'porta': porta, 'zerou': True, 'texto': 'Mandei o zero, mas a balança não voltou estável'}


TRAVA_AJUDANTE = threading.Lock()  # um pedido por vez (painel e zero automático usam os mesmos arquivos)


def zero_automatico(conf, cache, esperado, livre=SEGUNDOS_LIVRE_ZERO_AUTO):
    """
    Zero automático (1.28.6, como root): self livre e sem linha nova no selfcheckout.log há
    SEGUNDOS_LIVRE_ZERO_AUTO e duas leituras estáveis iguais (3 s entre elas) no peso da tara que
    ficou mais leve (esperado, kg, que o agente manda): nada mudou no prato desde a venda. Aí usa o
    zero normal (que confere o self livre de novo).
    """
    try:
        parado = time.time() - os.path.getmtime(os.path.join(conf['PASTA_LOGS_ACRUX'], 'selfcheckout.log'))
    except OSError:
        parado = 0
    if parado < livre:
        return {'texto': 'Sem zero automático: o self foi usado há %ds' % parado}
    a = ler_balanca_porta(conf, cache)
    if a.get('kg') is None:
        return dict(a, texto='Sem zero automático: %s' % a.get('texto'))
    if abs(a['kg'] - esperado) > 0.02:
        return dict(a, texto='Sem zero automático: balança em %s, não no peso da tara (%.3f kg)' % (a.get('texto'), esperado))
    time.sleep(3)
    b = ler_balanca_porta(conf, cache)
    if b.get('kg') is None:
        return dict(b, texto='Sem zero automático: %s' % b.get('texto'))
    if abs(b['kg'] - a['kg']) > 0.005 or abs(b['kg'] - esperado) > 0.02:
        return dict(b, texto='Sem zero automático: peso mudou (%s -> %s)' % (a.get('texto'), b.get('texto')))
    r = zerar_balanca_porta(conf, cache)
    r['kgAntes'] = b['kg']
    return r


def pedir_ao_ajudante(pedido, zerar=False, espera=25, modo=None, esperado=None, livre=SEGUNDOS_LIVRE_ZERO_AUTO, sha256=None):
    """Agente (nobody): passa o pedido ao ajudante e espera a resposta."""
    with TRAVA_AJUDANTE:
        return _pedir_ao_ajudante(pedido, zerar, espera, modo, esperado, livre, sha256)


def _pedir_ao_ajudante(pedido, zerar, espera, modo, esperado, livre, sha256=None):
    if not os.path.isdir(DIR_BALANCA) or os.path.islink(DIR_BALANCA):
        return {'texto': 'O ajudante da balança não está rodando neste caixa (reinstale o agente)'}
    resposta = os.path.join(DIR_BALANCA, 'resposta')
    try:
        os.unlink(resposta)
    except OSError:
        pass
    tmp = os.path.join(DIR_BALANCA, 'pedido.tmp')
    with open(tmp, 'w') as f:
        f.write('%d%s\n' % (pedido, ' A %.3f %d' % (esperado, livre) if modo == 'A' else ' U %s' % sha256 if modo == 'U'
                             else ' V' if modo == 'V' else ' Z' if zerar else ''))
    os.rename(tmp, os.path.join(DIR_BALANCA, 'pedido'))
    fim = time.time() + espera
    while time.time() < fim:
        time.sleep(0.5)
        try:
            with open(resposta, encoding='utf-8') as f:
                r = json.loads(f.read())
        except (OSError, ValueError):
            continue
        if isinstance(r, dict) and r.get('pedido') == pedido:
            try:
                os.unlink(resposta)
            except OSError:
                pass
            return r
    return {'texto': 'O ajudante da balança não respondeu (reinstale o agente)'}


def assinatura_valida(dados, assinatura_b64):
    """RSA PKCS#1 v1.5 com SHA-256, conferido com a CHAVE_ATUALIZACAO (só biblioteca padrão)."""
    try:
        n = int(CHAVE_ATUALIZACAO, 16)
        k = (n.bit_length() + 7) // 8
        sig = base64.b64decode(str(assinatura_b64 or ''))
        if len(sig) != k:
            return False
        em = pow(int.from_bytes(sig, 'big'), 65537, n).to_bytes(k, 'big')
        t = bytes.fromhex('3031300d060960864801650304020105000420') + hashlib.sha256(dados).digest()
        return hmac.compare_digest(em, b'\x00\x01' + b'\xff' * (k - len(t) - 3) + b'\x00' + t)
    except (ValueError, TypeError, OverflowError):
        return False


def conferir_agente(dados, assinatura, sha256, versao):
    """Motivo de NÃO instalar este arquivo (None = pode): sha256, assinatura, versão e sintaxe."""
    if not dados or len(dados) > 4 * 1024 * 1024:
        return 'arquivo vazio ou grande demais'
    if hashlib.sha256(dados).hexdigest() != sha256:
        return 'o arquivo baixado não é o que o painel pediu (sha256)'
    if not assinatura_valida(dados, assinatura):
        return 'assinatura inválida: arquivo não foi assinado pela chave do Painel Self'
    m = re.search(br"\nVERSAO = '([^']+)'", dados)
    if not m or (versao and m.group(1).decode('ascii', 'replace') != versao):
        return 'o arquivo não é a versão %s' % versao
    try:
        compile(dados, 'agente.py', 'exec')
    except SyntaxError as e:
        return 'arquivo com erro de sintaxe (linha %s)' % e.lineno
    return None


def ler_seguro(caminho, limite=4 * 1024 * 1024):
    """Lê um arquivo comum (nunca segue link) do DIR_BALANCA, que é do nobody."""
    import stat
    fd = os.open(caminho, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError('%s não é um arquivo comum' % caminho)
        partes, total = [], 0
        while True:
            b = os.read(fd, 65536)
            if not b:
                break
            total += len(b)
            if total > limite:
                raise OSError('%s grande demais' % caminho)
            partes.append(b)
        return b''.join(partes)
    finally:
        os.close(fd)


def gravar_trocando(destino, dados, modo):
    tmp = destino + '.trocando'
    with open(tmp, 'wb') as f:
        f.write(dados)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, modo)
    os.rename(tmp, destino)


def instalar_atualizacao(sha256):
    """Ajudante (root): confere de novo o novo.py que o agente deixou e troca o agente."""
    try:
        dados = ler_seguro(os.path.join(DIR_BALANCA, 'novo.py'))
        assinatura = ler_seguro(os.path.join(DIR_BALANCA, 'novo.sig'), 4096).decode('ascii', 'replace').strip()
    except OSError as e:
        return {'texto': 'o ajudante não leu o arquivo novo: %s' % e}
    m = re.search(br"\nVERSAO = '([^']+)'", dados)
    versao = m.group(1).decode('ascii', 'replace') if m else None
    erro = conferir_agente(dados, assinatura, sha256, versao)
    if erro:
        return {'texto': erro}
    if not os.path.isfile(DESTINO_AGENTE):
        return {'texto': 'não achei %s' % DESTINO_AGENTE}
    with open(DESTINO_AGENTE, 'rb') as f:
        anterior = f.read()
    gravar_trocando(DESTINO_AGENTE + '.anterior', anterior, 0o644)
    gravar_trocando(DESTINO_AGENTE, dados, 0o755)
    for nome in ('novo.py', 'novo.sig'):
        try:
            os.unlink(os.path.join(DIR_BALANCA, nome))
        except OSError:
            pass
    return {'ok': True, 'versao': versao, 'texto': 'versão %s instalada; reiniciando o agente' % versao}


def qtd_vozes(n, adjetivo=''):
    """'1 voz gravada', '3 vozes gravadas'."""
    return ('%d voz %s' % (n, adjetivo) if n == 1 else '%d vozes %ss' % (n, adjetivo) if adjetivo else '%d vozes' % n).strip()


def parece_mp3(dados):
    """MP3 pelo começo do arquivo: etiqueta ID3 ou quadro MPEG."""
    if len(dados) < 4:
        return False
    if dados[:3] == b'ID3':
        return True
    return dados[0] == 0xff and (dados[1] & 0xe0) == 0xe0


def sha256_voz(caminho):
    """sha256 de um arquivo comum (link ou ausente: None)."""
    try:
        if os.path.islink(caminho) or not os.path.isfile(caminho):
            return None
        with open(caminho, 'rb') as f:
            return hashlib.sha256(f.read(VOZES_LIMITE + 1)).hexdigest()
    except OSError:
        return None


def validar_lista_vozes(arquivos):
    """Lista do painel [{nome, fonte, sha256}] conferida, ou None."""
    if not isinstance(arquivos, list) or len(arquivos) > VOZES_MAXIMO:
        return None
    lista, nomes = [], set()
    for a in arquivos:
        if not isinstance(a, dict):
            return None
        nome, fonte, sha = str(a.get('nome', '')), str(a.get('fonte', '')), str(a.get('sha256', ''))
        if not NOME_VOZ.match(nome) or not NOME_VOZ.match(fonte) or not re.match(r'^[0-9a-f]{64}$', sha) or nome in nomes:
            return None
        nomes.add(nome)
        lista.append({'nome': nome, 'fonte': fonte, 'sha256': sha})
    return lista


def gravar_vozes(baixados):
    """Grava [(nome, sha256, dados)] na pasta resource do AcruxPDV (como root). Devolve {ok, texto}."""
    if not os.path.isdir(PASTA_ACRUX) or os.path.islink(PASTA_ACRUX):
        return {'texto': 'não achei %s' % PASTA_ACRUX}
    if os.path.islink(PASTA_VOZES):
        return {'texto': '%s é um link: não gravo' % PASTA_VOZES}
    if not os.path.isdir(PASTA_VOZES):
        os.mkdir(PASTA_VOZES, 0o755)
    for nome, sha, dados in baixados:
        if not NOME_VOZ.match(nome) or len(dados) > VOZES_LIMITE or hashlib.sha256(dados).hexdigest() != sha or not parece_mp3(dados):
            return {'texto': 'a voz %s não confere' % nome}
    for nome, sha, dados in baixados:
        destino = os.path.join(PASTA_VOZES, nome)
        if os.path.islink(destino):
            os.unlink(destino)
        gravar_trocando(destino, dados, 0o644)
    return {'ok': True, 'texto': '%d vozes gravadas em %s' % (len(baixados), PASTA_VOZES), 'gravados': len(baixados)}


def instalar_vozes():
    """Ajudante (root): lê a lista e os arquivos que o agente deixou em DIR_BALANCA, confere e grava."""
    pasta = os.path.join(DIR_BALANCA, 'vozes')
    try:
        texto = ler_seguro(os.path.join(DIR_BALANCA, 'vozes.lista'), 64 * 1024).decode('ascii', 'replace')
        baixados = []
        for linha in texto.splitlines()[:VOZES_MAXIMO]:
            m = re.match(r'^([a-z0-9_]{1,48}\.mp3) ([0-9a-f]{64})$', linha.strip())
            if not m:
                return {'texto': 'lista de vozes inválida'}
            baixados.append((m.group(1), m.group(2), ler_seguro(os.path.join(pasta, m.group(1)), VOZES_LIMITE)))
    except OSError as e:
        return {'texto': 'o ajudante não leu as vozes: %s' % e}
    try:
        return gravar_vozes(baixados)
    finally:
        try:
            os.unlink(os.path.join(DIR_BALANCA, 'vozes.lista'))
            for nome in os.listdir(pasta):
                os.unlink(os.path.join(pasta, nome))
        except OSError:
            pass


def confirmar_versao():
    """Agente: avisa o ajudante que esta versão falou com o painel (ver acompanhar_atualizacao)."""
    if not os.path.isdir(DIR_BALANCA) or os.path.islink(DIR_BALANCA) or os.geteuid() == 0:
        return True
    try:
        tmp = os.path.join(DIR_BALANCA, 'confirmado.tmp')
        with open(tmp, 'w') as f:
            f.write(VERSAO)
        os.rename(tmp, os.path.join(DIR_BALANCA, 'confirmado'))
        return True
    except OSError as e:
        log('Não avisei o ajudante da versão: %s' % e)
        return False


def acompanhar_atualizacao(pedido, versao):
    """
    Ajudante (root), logo depois de trocar o agente: reinicia o agente e espera a versão nova
    avisar (arquivo "confirmado") que falou com o painel. Sem aviso em ATUALIZACAO_CONFIRMA
    segundos, volta o agente anterior e deixa o motivo em "revertido" para ele mandar ao painel.
    Devolve True quando a versão nova ficou.
    """
    confirmado = os.path.join(DIR_BALANCA, 'confirmado')
    try:
        os.unlink(confirmado)
    except OSError:
        pass
    subprocess.call(['systemctl', 'restart', 'painel-self-agente'])
    fim = time.time() + ATUALIZACAO_CONFIRMA
    while time.time() < fim:
        time.sleep(2)
        try:
            if ler_seguro(confirmado, 64).decode('ascii', 'replace').strip() == versao:
                log('Atualização: a versão %s falou com o painel' % versao)
                return True
        except OSError:
            pass
    log('Atualização: a versão %s não falou com o painel em %d s; voltando a anterior' % (versao, ATUALIZACAO_CONFIRMA))
    try:
        with open(DESTINO_AGENTE + '.anterior', 'rb') as f:
            gravar_trocando(DESTINO_AGENTE, f.read(), 0o755)
        import pwd
        nobody = pwd.getpwnam('nobody')
        motivo = {'pedido': pedido, 'estado': 'revertido',
                  'texto': 'a versão %s não falou com o painel em %d s' % (versao, ATUALIZACAO_CONFIRMA)}
        tmp = os.path.join(DIR_BALANCA, 'revertido.tmp')
        try:
            os.unlink(tmp)
        except OSError:
            pass
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        with os.fdopen(fd, 'w') as f:
            f.write(json.dumps(motivo))
        os.chown(tmp, nobody.pw_uid, nobody.pw_gid)
        os.rename(tmp, os.path.join(DIR_BALANCA, 'revertido'))
    except Exception as e:
        log('Atualização: erro ao voltar a anterior: %s' % e)
    subprocess.call(['systemctl', 'restart', 'painel-self-agente'])
    return False


def ajudante_balanca(conf):
    """agente.py ajudante-balanca (como root): atende os pedidos do agente (ver DIR_BALANCA)."""
    import pwd
    if os.geteuid() != 0:
        sys.exit('O ajudante da balança precisa rodar como root.')
    nobody = pwd.getpwnam('nobody')
    if os.path.islink(DIR_BALANCA):
        sys.exit('%s é um link: não uso.' % DIR_BALANCA)
    if not os.path.isdir(DIR_BALANCA):
        os.mkdir(DIR_BALANCA, 0o700)
    os.chown(DIR_BALANCA, nobody.pw_uid, nobody.pw_gid)
    os.chmod(DIR_BALANCA, 0o700)
    log('Ajudante da balança (%s) esperando pedidos em %s' % (VERSAO, DIR_BALANCA))
    cache = {}
    arq = os.path.join(DIR_BALANCA, 'pedido')
    while True:
        time.sleep(0.5)
        if not os.path.isfile(arq) or os.path.islink(arq):
            continue
        try:
            fd = os.open(arq, os.O_RDONLY | os.O_NOFOLLOW)
            try:
                texto = os.read(fd, 128).decode('ascii', 'replace')
            finally:
                os.close(fd)
        except OSError:
            texto = ''
        try:
            os.unlink(arq)
        except OSError:
            pass
        m = re.match(r'^(\d{1,15})( Z| A (-?\d{1,2}\.\d{3})(?: (\d{2,4}))?| U ([0-9a-f]{64})| V)?\s*$', texto)
        if not m:
            continue
        acompanhar = None
        try:
            if m.group(2) == ' V':
                r = instalar_vozes()
            elif m.group(5):
                r = instalar_atualizacao(m.group(5))
                acompanhar = r.get('versao') if r.get('ok') else None
            elif m.group(3):
                livre = min(max(int(m.group(4) or SEGUNDOS_LIVRE_ZERO_AUTO), 30), 3600)
                r = zero_automatico(conf, cache, float(m.group(3)), livre)
            elif m.group(2):
                r = zerar_balanca_porta(conf, cache)
            else:
                r = ler_balanca_porta(conf, cache)
        except Exception as e:
            r = {'texto': 'Erro na balança: %s' % str(e)[:100]}
        r['pedido'] = int(m.group(1))
        # Arquivo novo (nunca segue link) e troca: o agente só vê a resposta inteira.
        tmp = os.path.join(DIR_BALANCA, 'resposta.%d' % os.getpid())
        try:
            os.unlink(tmp)
        except OSError:
            pass
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
            with os.fdopen(fd, 'w', encoding='utf-8') as f:
                f.write(json.dumps(r))
            os.rename(tmp, os.path.join(DIR_BALANCA, 'resposta'))
        except OSError as e:
            log('Ajudante da balança: não gravou a resposta: %s' % e)
        log('Pedido %s: %s%s' % (r['pedido'], r.get('texto'), ' (%s)' % r['porta'] if r.get('porta') else ''))
        if acompanhar:
            if acompanhar_atualizacao(r['pedido'], acompanhar):
                # Deu certo: sai para o systemd iniciar o ajudante já com o código novo.
                log('Ajudante: reiniciando na versão %s' % acompanhar)
                sys.exit(0)


def peso_conferencia(conf, segundos):
    """agente.py peso [segundos]: peso da balança de conferência agora (ou a cada 1 s por N s)."""
    if not self_livre(conf):
        sys.exit('O self não está livre: o AcruxPDV usa a balança de conferência na venda. Tente com ele livre.')
    porta, como = achar_porta_conferencia(conf)
    if not porta:
        sys.exit('Balança de conferência: %s' % como)
    print('Balança de conferência: %s (%s)' % (porta, como))
    # Venda começando (item, pagamento, cancelamento, tara) no selfcheckout.log: para na hora.
    # As linhas do leitor (LeitorOptico) aparecem com o self parado e não contam.
    log_self = Arquivo(os.path.join(conf['PASTA_LOGS_ACRUX'], 'selfcheckout.log'))
    log_self.ir_para_fim()
    inicio, anterior = time.time(), None
    while True:
        if any(re.search(r'^\S+ (VenderItem|Pagamento|VendaCancelar|Tara)', l) for l in log_self.linhas_novas()):
            sys.exit('O self começou a ser usado: parei de consultar a balança.')
        kg = kg_conferencia(perguntar_peso(porta)) or 'sem resposta'
        if kg != anterior or not segundos:
            print('%s  %s' % (time.strftime('%H:%M:%S'), kg))
            anterior = kg
        if time.time() - inicio >= segundos:
            return
        time.sleep(1)


def diagnostico(conf, segundos):
    """Só lê os logs e mostra o que o agente deduziria. Não envia nada, não abre porta."""
    print('Loja %s, PDV %s | logs em %s' % (conf['LOJA'] or '?', conf['PDV'] or '?', conf['PASTA_LOGS_ACRUX']))
    leitor = LeitorAcrux(conf)
    leitor.atualizar()
    anterior = None
    fim = time.time() + segundos
    while True:
        atual = (leitor.status(), leitor.vendas_dia(), leitor.total_dia(), tuple(sorted(leitor.condicoes().items())),
                 ' '.join(sorted(leitor.ops)), leitor.mt, 'trace' if leitor.tem_trace() else 'sem trace: selfcheckout + XML das NFC-e')
        if atual != anterior:
            print('%s [%s] status=%s vendas=%d total=%s alertas=%s | op=[%s] mt=[%s]' % (
                time.strftime('%H:%M:%S'), atual[6], atual[0], atual[1],
                '%.2f' % atual[2] if atual[2] is not None else '?', dict(atual[3]) or '-', atual[4], atual[5]))
            sys.stdout.flush()
            anterior = atual
        if time.time() >= fim:
            break
        time.sleep(1)
        leitor.atualizar()


# ---------------------------------------------------------------- turnos
# Turno do PDV normal: da abertura (mtAbrirCaixa) ao encerramento (mtFecharCaixa/mtEncerrarTurno),
# pela fila de saída do dia (cache/output/AAAA-MM-DD). O código que vem no encerramento é de quem
# fechou (às vezes o fiscal), por isso a operadora sai de cada nota (<infCpl>), não da fila.
# Hoje: guarda o que já leu de cada arquivo (a fila só cresce).
_CACHE_TURNO = {'dia': '', 'arquivos': {}}


def eventos_turno(dia):
    pasta = os.path.join(PASTA_ACRUX, 'cache', 'output', dia)
    try:
        nomes = [n for n in os.listdir(pasta) if n.isdigit()]
    except OSError:
        return []
    hoje = time.strftime('%Y-%m-%d') == dia
    if hoje and _CACHE_TURNO['dia'] != dia:
        _CACHE_TURNO['dia'], _CACHE_TURNO['arquivos'] = dia, {}
    ev = []
    for nome in nomes:
        lista = _CACHE_TURNO['arquivos'].get(nome) if hoje else None
        if lista is None:
            lista = []
            for h, _seq, op, _quem in LeitorAcrux.ler_registro_fila(os.path.join(pasta, nome)):
                tipo = 'A' if op == 'mtAbrirCaixa' else 'F' if op in ('mtFecharCaixa', 'mtEncerrarTurno') else None
                if not tipo:
                    continue
                try:
                    lista.append((int(time.mktime(time.strptime(h, '%Y%m%d%H%M%S')) * 1000), tipo))
                except ValueError:
                    pass
            if hoje:
                _CACHE_TURNO['arquivos'][nome] = lista
        ev.extend(lista)
    return sorted(ev)


def turnos_do_dia(dia, notas):
    """
    [operadora, abertura, encerramento, notas, valor, 1ª nota, última nota] por turno e operadora
    (horários em ms; abertura None = caixa já estava aberto no começo do dia ou sem registro;
    encerramento None = turno ainda aberto). Notas fora de qualquer turno: abertura e
    encerramento None.
    """
    intervalos, aberto = [], None
    for ms, tipo in eventos_turno(dia):
        if tipo == 'A':
            if aberto is None:
                aberto = ms
        elif aberto is not None:
            intervalos.append([aberto, ms])
            aberto = None
        elif not intervalos or ms - intervalos[-1][1] > 120000:  # fecharCaixa + encerrarTurno juntos = um só
            intervalos.append([None, ms])
    if aberto is not None:
        intervalos.append([aberto, None])
    grupos = {}
    for valor, op, ms in notas:
        i = -1
        if ms is not None:
            for k, (ini, fim) in enumerate(intervalos):
                lo = ini if ini is not None else (intervalos[k - 1][1] if k else 0)
                if ms >= lo and (fim is None or ms <= fim):
                    i = k
                    break
        g = grupos.setdefault((i, op), [int(op), intervalos[i][0] if i >= 0 else None,
                                        intervalos[i][1] if i >= 0 else None, 0, 0.0, ms, ms])
        g[3] += 1
        g[4] += valor
        if ms is not None:
            g[5] = ms if g[5] is None else min(g[5], ms)
            g[6] = ms if g[6] is None else max(g[6], ms)
    return [g[:4] + [round(g[4], 2)] + g[5:] for g in grupos.values()]


SQL_VENDAS_DIA = (
    "select count(distinct d.seqdocto), coalesce(sum(i.vlrtotal), 0) from tb_docto d join tb_doctocupom c using(seqdocto) join tb_doctoitem i using(seqdocto) where d.dtamovimento = '%s' and d.especie = 'CF' and c.status = 'V' and i.status = 'V'"
)


def vendas_banco(conf, dia):
    """
    Vendas e valor líquido do dia (AAAA-MM-DD) pelo banco local do AcruxPDV (MySQL), só leitura:
    cupons fiscais válidos (status V) e a soma dos itens válidos. É o mesmo número da Redução Z
    e já inclui as vendas em contingência e tira as canceladas. None se o banco não responder.
    """
    if conf.get('LER_BANCO', '1') != '1' or not re.match(r'^\d{4}-\d\d-\d\d$', dia):
        return None
    if not conf.get('BANCO_USUARIO') or not conf.get('BANCO_NOME'):
        return None  # sem BANCO_* no agente.conf (reinstale pelo instalar-todos.ps1)
    env = dict(os.environ, MYSQL_PWD=conf.get('BANCO_SENHA', ''))
    cmd = ['mysql', '--connect-timeout=5', '-u' + conf.get('BANCO_USUARIO', ''), '-N', '-B',
           conf.get('BANCO_NOME', ''), '-e', SQL_VENDAS_DIA % dia]
    p = None
    try:
        p = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        saida, _ = p.communicate(timeout=20)
    except Exception:
        if p is not None:
            try:
                p.kill()
            except Exception:
                pass
        return None
    partes = saida.decode('utf-8', 'replace').split()
    if p.returncode != 0 or len(partes) != 2:
        return None
    try:
        return int(partes[0]), round(float(partes[1]), 2)
    except ValueError:
        return None


def ler_historico(conf, dias):
    """
    Relê o que o AcruxPDV guardou dos últimos `dias` dias (e de hoje), para o painel recuperar
    o que perdeu enquanto esteve desligado:
      - vendas e valor de cada dia pelas NFC-e autorizadas (documento/nf-e/gerada/AAAAMMDD/NFCe),
        e por operadora (código no <infCpl> da nota);
      - "Self chamou o fiscal": pares EnviarAlerta -> RemoverAlerta do log app_DDMMAA.log.
    Só lê; não muda nada no caixa.
    """
    import datetime
    resultado = []
    hoje = datetime.date.today()
    for i in range(int(dias), -1, -1):
        d = hoje - datetime.timedelta(days=i)
        item = {'dia': d.strftime('%Y-%m-%d'), 'vendas': None, 'total': None, 'chamados': [],
                'contingencia': None, 'valorContingencia': None}
        pasta = os.path.join(PASTA_ACRUX, 'documento', 'nf-e', 'gerada', d.strftime('%Y%m%d'), 'NFCe')
        if os.path.isdir(pasta):
            notas = {}
            # Contingência: vendas sem nota autorizada, uma vez cada (ver LeitorAcrux.chave_venda).
            venda_aut = set()
            contingencia = {}  # chave da venda -> valor
            for nome in os.listdir(pasta):
                if not nome.endswith('-nfe.xml'):
                    continue
                try:
                    with open(os.path.join(pasta, nome), 'rb') as f:
                        xml = f.read().decode('utf-8', 'replace')
                except OSError:
                    continue
                n = LeitorAcrux.XML_NNF.search(xml)
                v = LeitorAcrux.XML_VNF.search(xml)
                valor = float(v.group(1)) if v else 0.0
                venda = LeitorAcrux.chave_venda(xml, nome)
                if '<cStat>100</cStat>' in xml and n and n.group(1) != '0':
                    venda_aut.add(venda)
                    op = LeitorAcrux.XML_OPERADORA.search(xml)
                    dh = LeitorAcrux.XML_DHEMI.search(xml)
                    ms = None
                    if dh:
                        try:
                            ms = int(time.mktime(time.strptime(''.join(dh.groups()), '%Y%m%d%H%M%S')) * 1000)
                        except ValueError:
                            pass
                    notas[n.group(1)] = (valor, str(int(op.group(1))) if op else '0', ms)
                else:
                    contingencia[venda] = valor
            for venda in venda_aut:
                contingencia.pop(venda, None)
            por_op = {}  # código da operadora -> [notas, valor]
            for valor, op, _ in notas.values():
                o = por_op.setdefault(op, [0, 0.0])
                o[0] += 1
                o[1] += valor
            item['vendas'] = len(notas)
            item['total'] = round(sum(x[0] for x in notas.values()), 2)
            item['operadoras'] = {k: [n, round(v, 2)] for k, (n, v) in por_op.items()}
            item['turnos'] = turnos_do_dia(item['dia'], list(notas.values()))
            item['contingencia'] = len(contingencia)
            item['valorContingencia'] = round(sum(contingencia.values()), 2)
        banco = vendas_banco(conf, item['dia'])
        if banco:
            # O banco é exato (igual à Redução Z): substitui as vendas/total das notas.
            item['vendas'], item['total'] = banco
            item['fonte'] = 'banco'
        arq = os.path.join(conf['PASTA_LOGS_ACRUX'], 'app_%s.log' % d.strftime('%d%m%y'))
        if os.path.exists(arq):
            # Nem todo caixa registra o RemoverAlerta (fim do chamado): sem ele, o chamado vai
            # sem fim (conta no total, mas fica fora do tempo de espera). EnviarAlerta repetido
            # em menos de 1 minuto é o mesmo chamado.
            aberto = None
            ultimo_envio = None
            with open(arq, encoding='latin-1', errors='replace') as f:
                for linha in f:
                    if 'Alerta' not in linha:
                        continue
                    campos = linha.rstrip('\r\n').split('\t')
                    try:
                        t = int(time.mktime(time.strptime(campos[0].strip(), '%d/%m/%Y %H:%M:%S')) * 1000)
                    except (ValueError, IndexError):
                        continue
                    if 'EnviarAlerta' in campos:
                        if aberto is not None and t - ultimo_envio >= 60000:
                            item['chamados'].append([aberto, None])
                            aberto = None
                        if aberto is None:
                            aberto = t
                        ultimo_envio = t
                    elif 'RemoverAlerta' in campos and aberto is not None:
                        item['chamados'].append([aberto, t])
                        aberto = None
            if aberto is not None:
                item['chamados'].append([aberto, None])
        if item['vendas'] is not None or item['chamados']:
            resultado.append(item)
    return resultado


def linha_de_comando(conf, args):
    """Atalho para scripts do PDV: fala com o agente que já está rodando."""
    base = 'http://127.0.0.1:%s' % conf['PORTA_LOCAL']
    acao = args[0]
    if acao == 'diagnostico':
        return diagnostico(conf, float(args[1]) if len(args) > 1 else 0)
    if acao == 'fiscal':
        # Só mostra a situação fiscal de hoje (notas sem autorização e erros de envio).
        leitor = LeitorAcrux(conf)
        leitor.atualizar()
        f = leitor.fiscal()
        hora = lambda ms: time.strftime('%H:%M:%S', time.localtime(ms / 1000)) if ms else '-'
        print('autorizadas=%d  pendentes=%d (desde %s)  erros de envio=%d (último %s)' % (
            f['autorizadas'], f['pendentes'], hora(f['pendenteDesde']), f['errosEnvio'], hora(f['ultimoErro'])))
        return
    if acao == 'estado':
        # Só mostra o estado que o agente enviaria (não envia nada).
        leitor = LeitorAcrux(conf)
        leitor.atualizar()
        janela = janela_ativa()
        print('estado=%s  fonte=%s  operador=%s  vendas=%s' % (
            leitor.status(),
            'fila de saída (PDV normal)' if leitor.usa_fila() else ('trace' if leitor.tem_trace() else 'selfcheckout.log'),
            leitor.fila_operador or '-', leitor.vendas_dia()))
        print('janela ativa: %s  pede senha do fiscal: %s' % (
            janela if janela is not None else '(xdotool não respondeu)', 'SIM' if condicoes_pdv(janela) else 'não'))
        return
    if acao == 'balanca':
        # Só mostra (não envia nada): cada tara do selfcheckout.log atual comparada com o zero
        # que a balança vinha usando, e se ela ficou com peso.
        leitor = LeitorAcrux(conf)
        caminho = os.path.join(conf['PASTA_LOGS_ACRUX'], 'selfcheckout.log')
        fmt = lambda kg: '-' if kg is None else ('%+.3f' % kg).replace('.', ',')
        with open(caminho, encoding='utf-8', errors='replace') as f:
            hora_ant = ''
            for linha in f:
                m = leitor.SELF.match(linha)
                if not m:
                    continue
                if linha[:12] < hora_ant:  # virou o dia: o agente recomeça a referência
                    leitor.zero_balanca, leitor.balanca_com_peso, leitor.zero_errado = None, None, False
                    leitor.tara_errada = None
                hora_ant = linha[:12]
                zero = leitor.zero_balanca
                leitor.acompanhar_tara(m.group(1), linha, time.time())
                if m.group(1) == 'TaraBalancaConferencia':
                    print('%s  zero antes %s  ->  %s' % (linha.split()[0], fmt(zero),
                          'FICOU COM PESO (%s kg)' % fmt(leitor.balanca_com_peso[1]) if leitor.balanca_com_peso
                          else 'ok, novo zero %s' % fmt(leitor.zero_balanca)))
        print('limite: %s kg  |  zero atual: %s' % (conf['LIMITE_TARA_KG'], fmt(leitor.zero_balanca)))
        return
    if acao == 'ajudante-balanca':
        return ajudante_balanca(conf)
    if acao == 'peso':
        return peso_conferencia(conf, float(args[1]) if len(args) > 1 else 0)
    if acao == 'historico':
        # Só mostra o que seria enviado ao painel (não envia nada).
        for d in ler_historico(conf, int(args[1]) if len(args) > 1 else HISTORICO_DIAS):
            ops = ' '.join('%s:%s/%s' % (k, n, v) for k, (n, v) in sorted((d.get('operadoras') or {}).items())) or '-'
            print('%s  vendas=%s  total=%s  contingencia=%s (%s)  chamados=%d  operadoras=%s' % (
                d['dia'], d['vendas'], d['total'], d['contingencia'], d['valorContingencia'], len(d['chamados']), ops))
            hm = lambda ms: time.strftime('%H:%M', time.localtime(ms / 1000)) if ms else '--:--'
            for t in sorted(d.get('turnos') or [], key=lambda t: t[5] or 0):
                print('    turno op %s  %s-%s  notas=%d valor=%s  (vendas %s-%s)' % (
                    t[0], hm(t[1]), hm(t[2]), t[3], t[4], hm(t[5]), hm(t[6])))
        return
    if acao == 'alerta':
        rota, corpo = '/alerta', {'alerta': args[1] if len(args) > 1 else 'ajuda',
                                  'mensagem': args[2] if len(args) > 2 else ''}
    elif acao == 'fim':
        rota, corpo = '/alerta/fim', {}
    elif acao == 'status':
        rota, corpo = '/status', {'status': args[1]}
        if len(args) > 2:
            corpo['operador'] = args[2]
    elif acao == 'estado':
        print(urllib.request.urlopen(base + '/estado', timeout=3).read().decode('utf-8'))
        return
    else:
        sys.exit('uso: agente.py [diagnostico [segundos] | balanca | peso [segundos] | alerta TIPO "MENSAGEM" | fim | status STATUS [OPERADOR] | estado]')
    req = urllib.request.Request(base + rota, data=json.dumps(corpo).encode('utf-8'), method='POST',
                                 headers={'Content-Type': 'application/json'})
    print(urllib.request.urlopen(req, timeout=3).read().decode('utf-8'))


def main():
    conf = ler_conf()
    if len(sys.argv) > 1:
        return linha_de_comando(conf, sys.argv[1:])
    faltando = [k for k in ('TOKEN', 'LOJA', 'PDV') if not conf[k]]
    if faltando:
        sys.exit('Configure %s em %s' % (', '.join(faltando), os.environ.get('PAINEL_CONF', CONF_PADRAO)))

    agente = Agente(conf)
    servidor = HTTPServer(('127.0.0.1', int(conf['PORTA_LOCAL'])), criar_handler(agente))
    threading.Thread(target=servidor.serve_forever, daemon=True).start()
    if agente.leitor:
        threading.Thread(target=agente.laco_logs, daemon=True).start()
    log('Agente %s | loja %s PDV %s | painel %s | logs AcruxPDV: %s'
        % (VERSAO, conf['LOJA'], conf['PDV'], conf['SERVIDOR'], 'sim' if agente.leitor else 'não'))
    try:
        agente.laco()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
