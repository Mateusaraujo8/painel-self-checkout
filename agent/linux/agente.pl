#!/usr/bin/perl
# Agente do Painel Self-Checkout para PDVs sem Python (ex.: Slackware 14.0).
# Mesma lógica do agente.py: lê os logs do AcruxPDV (só leitura), deduz a situação
# do self e envia ao painel. Usa só módulos que vêm com o Perl (5.14+):
# HTTP::Tiny e JSON::PP.
#
#   perl agente.pl                     # roda o agente
#   perl agente.pl diagnostico [seg]   # só lê os logs e mostra o que deduziu (não envia nada)
#
# Configuração: /etc/painel-self/agente.conf (ou o arquivo em PAINEL_CONF).
# Diferença do agente.py: não tem a API local (porta 8765); os alertas vêm só dos logs.
use strict;
use warnings;
use utf8;  # textos deste arquivo (com acento) são UTF-8
use HTTP::Tiny;
use JSON::PP;
use POSIX qw(strftime);
use Time::Local qw(timelocal);
use Time::HiRes ();  # hora das taras manuais em milissegundos

my $VERSAO = '1.30.1-perl';
# 1.30.0: vozes do self (igual à 1.30.0 do agente.py): confere /c5client/AcruxPDV/resource e, se faltar
# ou mudar uma voz, baixa do painel e o ajudante root grava. Não mexe no PDV normal (MINIMO_PDV fica).
# 1.29.3: igual à 1.29.3 do agente.py ("Retire os produtos" parado há 2 min conta como livre na atualização;
# pedido mais novo substitui o que espera). 1.29.1 e 1.29.2 foram só testes da atualização pelo painel.
# Versão mínima para o PDV normal (caixa com operador): a última que mudou algo para ele. A Saúde
# dos agentes só marca um PDV normal como desatualizado abaixo desta (selfs comparam com a VERSAO).
# Versão que muda só balança/self não mexe aqui.
my $MINIMO_PDV = '1.29.0-perl';
# 1.29.0: o PDV normal também precisa dela para ser atualizado pelo painel.
# Atualização pelo painel (1.29): só instala arquivo assinado com esta chave (RSA, e=65537). A chave
# privada fica só na máquina que gera os pacotes (deploy/assinar-agente.mjs); trocar esta linha
# exige reinstalar pelo instalar-todos.ps1 (o agente confia na chave que já traz).
my $CHAVE_ATUALIZACAO = 'ba534dabadce2a8c2f8bdf2fff19551734b0bf46357faa8bce9f95bafacc2aecc4010fcc9e63f694246504208a5bf78ea6dddb1348134fe9bfcdf8ef5de5d7b3b370f707ec2fcd59d3bf1ec2d5be3ba10a14cadf8e2485f71c7301e80832c548d65b180ef05c52107dc7b2dbaf2b89f67b5a3c64783b844bf5ab24ee4e017a75d67f574ce49fac2044941c145a765af5c5327509033b34b5757e62be53a77a6cd4d2822a6a755087a415cb30d8d6d1886f9a5b338125015b362fe62850e547e3f36be957308f9f5124e721a2489509d645dca1cd2842eb037e2378eda3bae7a8d5d2243cee55697d299692d250f0ada383c3bf0d64541b8d6ccbd0277d8d0efe75892fcf1305b859571f356ae995fe594c19eb823997903284266c31f4c085216cfc9b29c801aceac6ab14f334bb64cd02a4a25215b8883b4ca469f69fba3a411b0dcc1cef1be2fc10a8a44e79628f3057e6a30a258cbe0721e7d395d2e600146bc00c822a1c3c790f5e6e47396067b86601d04741675bb0e1da3e756270763f';
my $DESTINO_AGENTE = '/opt/painel-self/agente.pl';
my $ATUALIZACAO_ESPERA = 3600;     # espera até 60 min o caixa ficar livre (ou fechado)
my $ATUALIZACAO_CONFIRMA = 150;    # a versão nova tem este tempo para falar com o painel; senão volta
# Histórico mandado ao painel depois de conectar (recupera o que ele perdeu se esteve desligado).
my $HISTORICO_DIAS = 30;
my $HISTORICO_A_CADA = 6 * 3600;
# PDV normal: as vendas de hoje por operadora (pelas notas) vão ao painel a cada 10 min.
my $HOJE_A_CADA = 600;
my $PASTA_ACRUX = '/c5client/AcruxPDV';
# Vozes do self (1.30): o AcruxPDV toca resource/<nome>.mp3 no lugar do som embutido quando o arquivo existe.
my $PASTA_VOZES = "$PASTA_ACRUX/resource";
my $VOZES_A_CADA = 300;            # confere a pasta a cada 5 min
my $VOZES_LIMITE = 2 * 1024 * 1024; # por arquivo
my $VOZES_MAXIMO = 300;
my $NOME_VOZ = qr/^[a-z0-9_]{1,48}\.mp3$/;
$| = 1;
binmode STDOUT, ':encoding(UTF-8)';
binmode STDERR, ':encoding(UTF-8)';

my %PRIORIDADE = (
    erro => 3,
    chamado => 2, fiscal => 2, peso => 2, idade => 2, ajuda => 2, mensagem => 2, cancelamento => 2,
    pagamento => 2, pagamento_preso => 2,
    sem_papel => 1, balanca => 1, balanca_falha => 1,
);
my %ACOES_FISCAL = (
    mtDescontoItem => 'Desconto de item',
    mtCancelarItem => 'Cancelamento de item',
    mtCancelarCupom => 'Cancelamento da compra',
    mtConsultaPreco => 'Consulta de preço',
    mtTransacaoGerencialTEF => 'Operação de TEF',
);

sub registrar { print strftime('%Y-%m-%d %H:%M:%S', localtime), ' ', @_, "\n" }

# ---------------------------------------------------------------- configuração
sub ler_conf {
    my %c = (
        SERVIDOR => 'http://192.0.2.129:8080', TOKEN => '', LOJA => '', PDV => '', NOME => '',
        PORTA_VNC => '5900', INTERVALO => '5',
        LER_LOGS_ACRUX => '1', PASTA_LOGS_ACRUX => "$PASTA_ACRUX/log/aplicacao",
        SEGUNDOS_PESO => '15', SEGUNDOS_MENSAGEM => '45', SEGUNDOS_VENDA_PARADA => '300',
        # AcruxPDV reiniciou com cartão aprovado e venda aberta (tef_AAMMDD.txt + app_DDMMAA.log):
        # espera depois do reinício, para o programa abrir e mostrar a tela de novo.
        SEGUNDOS_TEF_PENDENTE => '20',
        # Balança de conferência: diferença (kg) entre a tara do fim da venda e o zero que ela
        # vinha usando a partir da qual "ficou com peso" (sacola esquecida em cima).
        # (as taras normais variam até ~0,04 kg entre uma venda e outra).
        LIMITE_TARA_KG => '0.08',
        # Vendas pelo banco local do AcruxPDV (MySQL), só leitura: igual à Redução Z.
        # Usuário, senha e nome do banco ficam só no agente.conf (fora do código e do GitHub).
        LER_BANCO => '1', BANCO_USUARIO => '', BANCO_SENHA => '', BANCO_NOME => '',
    );
    my $arq = $ENV{PAINEL_CONF} || '/etc/painel-self/agente.conf';
    if (open my $f, '<', $arq) {
        while (my $l = <$f>) {
            $l =~ s/[\r\n]+$//;
            next if $l =~ /^\s*(#|$)/ or $l !~ /=/;
            my ($k, $v) = split /=/, $l, 2;
            $k =~ s/^\s+|\s+$//g;
            $v =~ s/^\s+|\s+$//g;
            $v =~ s/^["']|["']$//g;
            $c{$k} = $v;
        }
        close $f;
    }
    for my $k (keys %c) { $c{$k} = $ENV{$k} if defined $ENV{$k} && $ENV{$k} ne '' }
    unless ($c{LOJA} ne '' && $c{PDV} ne '') {
        my $texto = '';
        for my $n ('AcruxPDV.info', 'AcruxPDV.terminal') {
            if (open my $f, '<', "$PASTA_ACRUX/$n") { local $/; $texto .= <$f> . "\n"; close $f }
        }
        $c{LOJA} = int($1) if $c{LOJA} eq '' && $texto =~ /NroEmpresa\s*=\s*(\d+)/;
        $c{PDV} = int($1) if $c{PDV} eq '' && $texto =~ /NroCheckout\s*=\s*(\d+)/;
    }
    return \%c;
}

# ---------------------------------------------------------------- acompanhar arquivo (tail -f)
sub novo_arquivo { my ($caminho) = @_; return { caminho => $caminho, pos => 0, resto => '' } }

sub ir_para_fim { my ($a) = @_; $a->{pos} = -s $a->{caminho} || 0 }

sub linhas_novas {
    my ($a) = @_;
    my $tam = -s $a->{caminho};
    return () unless defined $tam;
    if ($tam < $a->{pos}) { $a->{pos} = 0; $a->{resto} = '' }  # recriado/truncado
    return () if $tam == $a->{pos};
    open my $f, '<:raw', $a->{caminho} or return ();
    seek $f, $a->{pos}, 0;
    my $dados = '';
    read $f, $dados, $tam - $a->{pos};
    close $f;
    $a->{pos} = $tam;
    my @partes = split /\n/, $a->{resto} . $dados, -1;
    $a->{resto} = pop @partes;
    s/\r$// for @partes;
    return @partes;
}

# ---------------------------------------------------------------- leitura dos logs do AcruxPDV
sub novo_leitor {
    my ($conf) = @_;
    my $l = {
        pasta => $conf->{PASTA_LOGS_ACRUX},
        limite_peso => $conf->{SEGUNDOS_PESO},
        limite_msg => $conf->{SEGUNDOS_MENSAGEM},
        limite_venda_parada => $conf->{SEGUNDOS_VENDA_PARADA},
        limite_tara => $conf->{LIMITE_TARA_KG},
        limite_tef => $conf->{SEGUNDOS_TEF_PENDENTE} || 20,
        dia => '',
    };
    $l->{selfck} = novo_arquivo("$l->{pasta}/selfcheckout.log");
    $l->{primeira_selfck} = 1;
    zerar_dia($l);
    return $l;
}

sub zerar_dia {
    my ($l) = @_;
    $l->{ops} = {}; $l->{mt} = ''; $l->{vendas} = 0; $l->{total} = 0;
    $l->{dialogo_desde} = undef; $l->{peso_desde} = undef; $l->{peso_pagto} = undef;
    # Item que não conferiu na balança (ver conferir_peso_item): [desde, diferença em kg]
    $l->{peso_item} = undef;
    # Balança de conferência (ver acompanhar_tara): o zero que ela vinha usando e, quando a tara
    # ficou com peso, [desde, diferença em kg]; zero_errado = venda começou sobre a tara com peso.
    $l->{zero_balanca} = undef; $l->{balanca_com_peso} = undef; $l->{zero_errado} = 0;
    $l->{tara_errada} = undef;  # peso da última tara fora do zero (sobrevive à venda seguinte)
    # Taras manuais ainda não enviadas ao painel: [hora em ms, peso, havia o alerta "balança
    # ficou com peso", a balança ficou certa]. Ver registrar_tara.
    $l->{taras_manuais} = []; $l->{evento_anterior} = undef;
    # Para caixas sem trace: estado pelo selfcheckout.log e vendas pelas NFC-e autorizadas
    $l->{status_selfck} = 'livre'; $l->{notas} = {}; $l->{cache_nfce} = {}; $l->{proxima_nfce} = 0;
    # Chamado do fiscal (EnviarAlerta no log da aplicação) e cancelamento de item
    $l->{chamado_desde} = undef; $l->{cancelamento_desde} = undef;
    # Cartão recusado nesta compra ([hora, código]) e taras da balança que falharam seguidas
    # (a próxima tara boa no selfcheckout.log zera). Ambos vêm do log da aplicação.
    $l->{recusas} = []; $l->{falhas_tara} = 0; $l->{falha_tara_em} = undef;
    # TEF (tef_AAMMDD.txt): cupom da transação em curso e, quando o cartão foi aprovado,
    # [hora da aprovação, cupom] até o FinalizaTransacao desse cupom. Se o AcruxPDV trava ou
    # reinicia nesse meio, o self fica em "Pagamento do documento iniciado" com R$ 0,00.
    $l->{tef_cupom} = undef; $l->{tef_aprovado} = undef;
    $l->{reinicios} = [];  # IniciarProcessos do AcruxPDV no log da aplicação de hoje (hora do log)
    $l->{ultimo_mov_venda} = time; $l->{notas_iniciais} = 0;
    # Situação fiscal: erros de envio da NFC-e no log nfe_AAMMDD.log de hoje
    $l->{erros_nfe} = []; $l->{proxima_log_nfe} = 0;
}

# Erros de envio da NFC-e hoje (horário de cada um), do log fiscal do AcruxPDV.
# Cada bloco começa com "11-11-26 07:19:54 Mt=..."; erro é "Erro na thread de envio" ou "Erro HTTP".
sub ler_log_nfe {
    my ($l) = @_;
    my @erros;
    my $t;
    if (open my $f, '<', "$l->{pasta}/nfe_" . strftime('%y%m%d', localtime) . '.log') {
        while (my $linha = <$f>) {
            if ($linha =~ /^(\d\d)-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) /) {
                $t = timelocal($6, $5, $4, $1, $2 - 1, 2000 + $3);
            } elsif (defined $t && ($linha =~ /Erro na thread de envio/ || $linha =~ /Erro HTTP/)) {
                push @erros, $t;
            }
        }
        close $f;
    }
    $l->{erros_nfe} = \@erros;
}

# Notas sem autorização: rascunhos criados DEPOIS da última nota autorizada (os anteriores são
# vendas abandonadas), mais os erros de envio desde então.
sub fiscal {
    my ($l) = @_;
    my @c = values %{ $l->{cache_nfce} };
    my @aut = map { $_->[0] } grep { $_->[1] } @c;
    my $ultima = 0;
    for (@aut) { $ultima = $_ if $_ > $ultima }
    my @pend = sort { $a <=> $b } map { $_->[0] } grep { !$_->[1] && $_->[0] > $ultima } @c;
    my @erros = sort { $a <=> $b } grep { $_ > $ultima } @{ $l->{erros_nfe} };
    # Contingência: vendas do dia sem nota autorizada no caixa. A mesma venda pode deixar dois
    # arquivos (tentativa normal que falhou + emissão em contingência): conta uma vez, pela
    # chave da venda (cNF + dhEmi + vNF); se uma delas foi autorizada, não é contingência.
    my %venda_aut = map { $_->[4] => 1 } grep { $_->[1] } @c;
    my %nao_por_venda;
    $nao_por_venda{ $_->[4] } = $_->[3] for grep { !$_->[1] && !$venda_aut{ $_->[4] } } @c;
    my @nao = keys %nao_por_venda;
    my $valor_nao = 0;
    $valor_nao += $_ for values %nao_por_venda;
    return {
        autorizadas => 0 + scalar @aut,
        contingencia => 0 + scalar @nao,
        valorContingencia => 0 + sprintf('%.2f', $valor_nao),
        pendentes => 0 + scalar @pend,
        pendenteDesde => @pend ? 1000 * $pend[0] : undef,
        errosEnvio => 0 + scalar @erros,
        ultimoErro => @erros ? 1000 * $erros[-1] : undef,
    };
}

# O AcruxPDV avisa o monitor do fiscal e registra no log da aplicação quando o envio falha:
# EnviarAlerta = o self chamou o fiscal; RemoverAlerta = o chamado acabou.
# '14/11/2026 11:45:20<TAB>Information<TAB>AcruxPDV<TAB>...<TAB>IniciarProcessos<TAB>...': o AcruxPDV abriu.
sub ver_reinicio {
    my ($l, $linha) = @_;
    my @c = split /\t/, $linha;
    return unless @c > 6 && $c[2] eq 'AcruxPDV' && $c[6] eq 'IniciarProcessos' && length($c[0]) >= 19;
    push @{ $l->{reinicios} }, hora_do_log(substr($c[0], 11, 8));
    splice @{ $l->{reinicios} }, 0, @{ $l->{reinicios} } - 50 if @{ $l->{reinicios} } > 50;
}

sub linha_app {
    my ($l, $linha) = @_;
    ver_reinicio($l, $linha);
    my %campos = map { $_ => 1 } split /\t/, $linha;
    if ($campos{EnviarAlerta}) { $l->{chamado_desde} = time unless defined $l->{chamado_desde} }
    elsif ($campos{RemoverAlerta}) { $l->{chamado_desde} = undef }
    # Campos: data hora, nível, AcruxPDV, versão, unidade, guid, método, texto.
    my @c = split /\t/, $linha;
    return if @c < 8;
    my ($metodo, $texto) = ($c[6], $c[7]);
    $texto =~ s/^\s+|\s+$//g;
    if ($metodo eq 'ExecutarTEF' && $texto =~ /^Retorno/) {
        # Só aparece quando o TEF não aprova: "Retorno: 14" (código da recusa) ou
        # "Retorno: Operação cancelada" (o próprio cliente desistiu: não conta).
        if ($texto !~ /cancelad/i) {
            (my $codigo = $texto) =~ s/^[^:]*:\s*//;
            push @{ $l->{recusas} }, [ time, substr($codigo, 0, 30) ];
            splice @{ $l->{recusas} }, 0, @{ $l->{recusas} } - 10 if @{ $l->{recusas} } > 10;
        }
    } elsif ($metodo eq 'TaraBalancaConferencia') {
        # "-1" ou "Falha ao ler o peso na balança -1": a tara do fim da venda não aconteceu.
        $l->{falhas_tara}++;
        $l->{falha_tara_em} = time;
    }
}

# Log do TEF (CliSiTef) do AcruxPDV, ex.:
#   11:41:09.020: IniciarFuncao 3 CupomFiscal 28147 Valor 103,50 ...
#   11:41:18.968: Comando <TAB>3 TipoCampo -1<TAB>RX <- Transacao Aprov.
#   11:41:26.530: FinalizaTransacao Confirma 1 CupomFiscal 28147
# Aprovado e sem FinalizaTransacao: o AcruxPDV travou/reiniciou depois de cobrar o cartão.
sub linha_tef {
    my ($l, $linha) = @_;
    return unless $linha =~ /^\d\d:\d\d:\d\d\.\d{3}:/;
    if ($linha =~ /IniciarFuncao \d+ CupomFiscal (\d+)/) {
        $l->{tef_cupom} = $1;
        $l->{tef_aprovado} = undef;  # transação nova: a anterior já terminou de algum jeito
    } elsif (index($linha, 'Transacao Aprov') >= 0 && defined $l->{tef_cupom}) {
        $l->{tef_aprovado} = [ hora_do_log($linha), $l->{tef_cupom} ];
    } elsif ($linha =~ /FinalizaTransacao Confirma \d CupomFiscal (\d+)/) {
        $l->{tef_aprovado} = undef if $l->{tef_aprovado} && $l->{tef_aprovado}[1] eq $1;
        $l->{tef_cupom} = undef;
    }
}

# 95 -> '1min35s'; 3200 -> '53min'; 40 -> '40s'.
sub duracao_curta {
    my ($s) = @_;
    $s = int($s);
    return "${s}s" if $s < 60;
    return sprintf('%dmin%02ds', int($s / 60), $s % 60) if $s < 600;
    return sprintf('%dmin', int($s / 60));
}

# Chave da venda de uma NFC-e: código numérico (cNF) + emissão (dhEmi) + valor (vNF). Quando a
# nota normal falha e o caixa emite de novo em contingência, os dois arquivos têm a mesma chave
# (número e chave de acesso diferentes). Sem esses campos, a venda é o próprio arquivo.
sub chave_venda {
    my ($xml, $nome) = @_;
    my ($cnf) = $xml =~ /<cNF>(\d+)<\/cNF>/;
    my ($dh) = $xml =~ /<dhEmi>([^<]+)<\/dhEmi>/;
    my ($v) = $xml =~ /<vNF>([\d.]+)<\/vNF>/;
    return defined $cnf && defined $dh ? join('|', $cnf, $dh, $v // '') : "arq|$nome";
}

# Vendas e valor líquido do dia (AAAA-MM-DD) pelo banco local do AcruxPDV (MySQL), só leitura:
# cupons fiscais válidos (status V) e a soma dos itens válidos. É o mesmo número da Redução Z e
# já inclui as vendas em contingência e tira as canceladas. Devolve () se o banco não responder.
sub vendas_banco {
    my ($conf, $dia) = @_;
    return () unless ($conf->{LER_BANCO} // '1') eq '1' && $dia =~ /^\d{4}-\d\d-\d\d$/;
    # Sem BANCO_* no agente.conf (reinstale pelo instalar-todos.ps1).
    return () unless ($conf->{BANCO_USUARIO} // '') ne '' && ($conf->{BANCO_NOME} // '') ne '';
    my $sql = "select count(distinct d.seqdocto), coalesce(sum(i.vlrtotal), 0) from tb_docto d join tb_doctocupom c using(seqdocto) join tb_doctoitem i using(seqdocto) where d.dtamovimento = '$dia' and d.especie = 'CF' and c.status = 'V' and i.status = 'V'";
    local $ENV{MYSQL_PWD} = $conf->{BANCO_SENHA} // '';
    my $saida = '';
    my $ok = eval {
        local $SIG{ALRM} = sub { die "tempo\n" };
        alarm 20;
        my $pid = open(my $p, '-|');
        die "fork\n" unless defined $pid;
        if (!$pid) {
            open STDERR, '>', '/dev/null';
            exec 'mysql', '--connect-timeout=5', '-u' . ($conf->{BANCO_USUARIO} // ''), '-N', '-B',
                $conf->{BANCO_NOME}, '-e', $sql;
            exit 127;
        }
        local $/;
        $saida = <$p> // '';
        close $p;
        alarm 0;
        $? == 0;
    };
    alarm 0;
    return () unless $ok;
    my @partes = split ' ', $saida;
    return () unless @partes == 2 && $partes[0] =~ /^\d+$/ && $partes[1] =~ /^[\d.]+$/;
    return (0 + $partes[0], 0 + sprintf('%.2f', $partes[1]));
}

# Vendas e valor do dia pelas NFC-e autorizadas (caixas sem trace):
# documento/nf-e/gerada/AAAAMMDD/NFCe/<chave>-nfe.xml com <cStat>100</cStat> e o total em <vNF>.
sub varrer_nfce {
    my ($l) = @_;
    my $pasta = "$PASTA_ACRUX/documento/nf-e/gerada/" . strftime('%Y%m%d', localtime) . '/NFCe';
    opendir(my $dh, $pasta) or return;
    my $mudou = 0;
    for my $nome (grep { /-nfe\.xml$/ } readdir $dh) {
        my $caminho = "$pasta/$nome";
        my $mtime = (stat $caminho)[9];
        next unless defined $mtime;
        next if $l->{cache_nfce}{$nome} && $l->{cache_nfce}{$nome}[0] == $mtime;
        open my $f, '<:raw', $caminho or next;
        my $xml = do { local $/; <$f> };
        close $f;
        my $ok = index($xml, '<cStat>100</cStat>') >= 0;
        my ($numero) = $xml =~ /<nNF>(\d+)<\/nNF>/;
        my ($valor) = $xml =~ /<vNF>([\d.]+)<\/vNF>/;
        $numero = '0' unless defined $numero;
        $l->{cache_nfce}{$nome} = [$mtime, ($ok && $numero ne '0') ? 1 : 0, $numero, $valor || 0, chave_venda($xml, $nome)];
        $mudou = 1;
    }
    closedir $dh;
    if ($mudou) {
        my %notas;
        for my $c (values %{ $l->{cache_nfce} }) { $notas{ $c->[2] } = $c->[3] if $c->[1] }
        # Nota nova autorizada: a venda terminou (a primeira varredura do dia só conta).
        $l->{status_selfck} = 'livre' if $l->{notas_iniciais} && keys(%notas) > keys(%{ $l->{notas} });
        $l->{notas} = \%notas;
        $l->{notas_iniciais} = 1;
    }
}

sub tem_trace { my ($l) = @_; return -e "$l->{pasta}/trace_$l->{dia}.log" }

sub atualizar_leitor {
    my ($l) = @_;
    my $hoje = strftime('%d%m%y', localtime);
    my $historico = 0;
    if ($hoje ne $l->{dia}) {
        $l->{dia} = $hoje;
        zerar_dia($l);
        $l->{trace} = novo_arquivo("$l->{pasta}/trace_$hoje.log");
        $l->{app} = novo_arquivo("$l->{pasta}/app_$hoje.log");
        # Reinícios do AcruxPDV que já estão no log (o agente pode ter começado depois).
        ver_reinicio($l, $_) for linhas_novas($l->{app});
        ir_para_fim($l->{app});  # chamados: só os que acontecem daqui em diante
        # TEF: lido desde o começo (o horário vem do log), para achar uma aprovação pendente
        # mesmo depois de o agente reiniciar.
        $l->{tef} = novo_arquivo("$l->{pasta}/tef_" . strftime('%y%m%d', localtime) . '.txt');
        $historico = 1;
    }
    linha_trace($l, $_) for linhas_novas($l->{trace});
    linha_app($l, $_) for linhas_novas($l->{app});
    linha_tef($l, $_) for linhas_novas($l->{tef});
    $l->{dialogo_desde} = time if $historico && defined $l->{dialogo_desde};
    # As notas são lidas em todos os caixas (notas sem autorização); as vendas só saem delas
    # nos caixas sem trace (ver vendas_dia).
    if (time >= $l->{proxima_nfce}) {
        $l->{proxima_nfce} = time + 15;
        varrer_nfce($l);
    }
    if (time >= $l->{proxima_log_nfe}) {
        $l->{proxima_log_nfe} = time + 30;
        ler_log_nfe($l);
    }
    if (time >= ($l->{proxima_fila} || 0)) {
        $l->{proxima_fila} = time + 3;
        ler_fila($l);
    }
    my $hist_selfck = $l->{primeira_selfck};
    $l->{primeira_selfck} = 0;
    linha_selfck($l, $_, $hist_selfck) for linhas_novas($l->{selfck});
}

sub vendas_dia { my ($l) = @_; return tem_trace($l) ? $l->{vendas} : scalar keys %{ $l->{notas} } }
sub total_dia {
    my ($l) = @_;
    my $t = 0;
    if (tem_trace($l)) { $t = $l->{total} } else { $t += $_ for values %{ $l->{notas} } }
    return 0 + sprintf('%.2f', $t);
}

sub linha_trace {
    my ($l, $linha) = @_;
    if ($linha =~ /^\d{9} \d\d:\d\d:\d\d\.\d{3} (.*)$/) {
        my $t = $1;
        if    ($t =~ /^CreateForm frmMessageDlg/) { $l->{dialogo_desde} = time }
        elsif ($t =~ /^CloseForm frmMessageDlg/)  { $l->{dialogo_desde} = undef }
        elsif ($t =~ /^Venda\.Perf/)              { $l->{vendas}++; $l->{recusas} = [] }  # recusas eram desta venda
        elsif ($t =~ /^RegistrarTroco\.ValoresCupomCorrente.*SubTotal=(\d+(?:,\d+)?)/) {
            (my $v = $1) =~ tr/,/./;
            $l->{total} += $v;
        }
        return;
    }
    (my $limpa = $linha) =~ s/^\s+|\s+$//g;
    if ($limpa =~ /^op:\[(.*)\]$/) {
        $l->{ops} = { map { $_ => 1 } split ' ', $1 };
        $l->{mt} = '' unless $l->{ops}{opAutenticacao};
    } elsif ($limpa =~ /^mt:\[(.*)\]$/) {
        ($l->{mt} = $1) =~ s/^\s+|\s+$//g;
    }
}

# '11:27:48.071 ...' -> horário de hoje em segundos (epoch)
sub hora_do_log {
    my ($linha) = @_;
    return time unless $linha =~ /^(\d\d):(\d\d):(\d\d)/;
    my @t = localtime;
    return POSIX::mktime($3, $2, $1, $t[3], $t[4], $t[5], 0, 0, -1) || time;
}

sub linha_selfck {
    my ($l, $linha, $historico) = @_;
    return unless $linha =~ /^\d\d:\d\d:\d\d\.\d{3} (\w+) (\d+):/;
    my ($ev, $passo) = ($1, $2);
    if ($ev =~ /^(VenderItem|Pagamento|VendaCancelar|TaraBalanca)/) { $l->{ultimo_mov_venda} = hora_do_log($linha) }
    if ($ev eq 'VenderItemApos') { $l->{status_selfck} = 'em_venda' }
    elsif ($ev eq 'PagamentoAntes' || ($ev eq 'PagamentoApos' && $passo == 1)) { $l->{status_selfck} = 'pagamento' }
    elsif ($ev eq 'TaraBalancaConferencia' || ($ev eq 'PagamentoApos' && $passo >= 2)) { $l->{status_selfck} = 'livre' }
    my $anterior = $l->{evento_anterior};
    $l->{evento_anterior} = $ev unless $ev eq 'LeitorOptico';
    return if $historico;  # peso: só o que acontece daqui em diante
    my $agora = time;
    # Compra terminou (pagou, cancelou a venda ou tarou no fim): as recusas do cartão eram dela.
    $l->{recusas} = [] if $ev eq 'TaraBalancaConferencia' || ($ev eq 'PagamentoApos' && $passo >= 2)
        || ($ev =~ /^VendaCancelar/ && $ev !~ /^VendaCancelarItem/);
    if ($ev eq 'TaraBalancaConferencia') {
        my $peso = valor_log($linha, 'PesoBalanca');
        $l->{falhas_tara} = 0 if defined $peso && $peso > -999;  # tara boa: a balança voltou a responder
    }
    my $tara_manual = $ev eq 'TaraBalancaConferencia' ? registrar_tara($l, $anterior, $linha) : undef;
    # Cancelamento de item: exige o fiscal. Passo 4 encerra; a venda seguir também.
    if ($ev eq 'VendaCancelarItemAntes') {
        if ($passo >= 4) { $l->{cancelamento_desde} = undef }
        else { $l->{cancelamento_desde} = $agora unless defined $l->{cancelamento_desde} }
    } elsif ($ev eq 'VenderItemApos' || $ev eq 'PagamentoAntes' || $ev eq 'TaraBalancaConferencia') {
        $l->{cancelamento_desde} = undef;
    }
    # Chamado do fiscal: cliente voltou a usar o caixa = atendimento terminou.
    if (defined $l->{chamado_desde} && $agora - $l->{chamado_desde} > 5
        && (($ev eq 'VenderItemApos' && $passo == 0) || $ev eq 'PagamentoAntes' || $ev eq 'TaraBalancaConferencia')) {
        $l->{chamado_desde} = undef;
    }
    # Passos 15/16: o self espera o peso bater; 17 (ou novo item/pagamento) encerra a espera.
    if ($ev eq 'VenderItemApos' && ($passo == 15 || $passo == 16)) {
        $l->{peso_desde} = time unless defined $l->{peso_desde};
    } elsif (($ev eq 'VenderItemApos' && ($passo == 0 || $passo == 17)) || $ev =~ /^Pagamento/) {
        $l->{peso_desde} = undef;
    }
    conferir_peso_item($l, $ev, $passo, $linha, $agora);
    conferir_peso_pagamento($l, $ev, $passo, $linha, $agora);
    acompanhar_tara($l, $ev, $linha, $agora);
    push @$tara_manual, ($l->{balanca_com_peso} ? 0 : 1) if $tara_manual;  # a balança ficou certa?
}

# Separa a tara manual da automática. No fim da venda o AcruxPDV tara sozinho, logo depois do
# pagamento (ou do cancelamento da venda). Uma tara sem pagamento/cancelamento logo antes foi
# pedida pelo fiscal com o código de tara no leitor do self (pelo teclado ou pelo VNC o AcruxPDV
# não aceita). O log não diferencia mais que isso: não há linha do leitor antes.
# Chamada antes de acompanhar_tara, para saber se havia o alerta "balança ficou com peso".
sub registrar_tara {
    my ($l, $anterior, $linha) = @_;
    return undef if defined $anterior && $anterior =~ /^(Pagamento|VendaCancelar)/;
    my $peso = valor_log($linha, 'PesoBalanca');
    $peso = undef if defined $peso && $peso <= -999;
    my $t = [ int(Time::HiRes::time() * 1000), $peso, ($l->{balanca_com_peso} ? 1 : 0) ];
    push @{ $l->{taras_manuais} }, $t;
    splice @{ $l->{taras_manuais} }, 0, @{ $l->{taras_manuais} } - 50 if @{ $l->{taras_manuais} } > 50;
    return $t;
}

# Balança de conferência que ficou com peso depois da tara (sacola esquecida em cima).
# A balança vazia quase nunca marca 0: tem um desvio próprio (ex.: -0,145 kg), que o AcruxPDV
# guarda como zero e mostra em cada linha da venda (PesoTara). No fim da venda ele tara de novo
# (TaraBalancaConferencia, PesoBalanca = o novo zero). Se esse novo zero se afastar do anterior
# mais que LIMITE_TARA_KG, a tara foi feita com peso em cima: vira o alerta "balanca" até alguém
# tarar com a balança vazia (o fiscal passa o código de tara) ou outra venda começar.
# Comparar com 0 (como antes) dava alarme em quase toda venda.
sub valor_log {
    my ($linha, $nome) = @_;
    return undef unless $linha =~ /\b$nome (-?\d+(?:,\d+)?)/;
    (my $v = $1) =~ tr/,/./;
    return $v + 0;
}

sub acompanhar_tara {
    my ($l, $ev, $linha, $agora) = @_;
    if ($ev eq 'TaraBalancaConferencia') {
        my $peso = valor_log($linha, 'PesoBalanca');
        return if !defined $peso || $peso <= -999;  # leitura instável: não decide nada
        if (!defined $l->{zero_balanca}) { $l->{zero_balanca} = $peso; return }  # primeira tara vista
        my $dif = $peso - $l->{zero_balanca};
        $l->{zero_errado} = 0;
        my $b = $l->{balanca_com_peso};
        my $fora = abs($dif) >= $l->{limite_tara} - 1e-9;
        if ($fora && defined $l->{tara_errada} && abs($peso - $l->{tara_errada}) < $l->{limite_tara} / 2) {
            # Duas taras seguidas no mesmo valor fora do zero, com ou sem venda no meio: o zero da
            # balança mudou de verdade e o AcruxPDV já vende com ele (24-5 em 15/11: zero -1,545 kg
            # a tarde toda, 23 alertas "mais leve" com as vendas normais). Vira a nova referência.
            $l->{balanca_com_peso} = undef;
            $l->{zero_balanca} = $peso;
            $l->{tara_errada} = undef;
        } elsif ($fora) {
            $l->{balanca_com_peso} = [ $b ? $b->[0] : $agora, $dif, $peso ];
            $l->{tara_errada} = $peso;
        } else {
            $l->{balanca_com_peso} = undef;
            $l->{zero_balanca} = $peso;  # tara boa: acompanha o desvio lento da balança
            $l->{tara_errada} = undef;
        }
        return;
    }
    if ($ev eq 'VenderItemApos' && $l->{balanca_com_peso}) {
        # Outra venda começou com a balança ainda com peso: o aviso já não ajuda, mas o zero desta
        # venda é a tara errada e não pode virar referência até a próxima tara.
        $l->{balanca_com_peso} = undef;
        $l->{zero_errado} = 1;
    }
    my $zero = valor_log($linha, 'PesoTara');
    $l->{zero_balanca} = $zero if defined $zero && $zero > -999 && !$l->{balanca_com_peso} && !$l->{zero_errado};
}

# ---------------------------------------------------------------- tela do caixa
# O agente só LÊ a janela ativa (senha do fiscal nos PDVs normais). Não aperta tecla nenhuma.

# DISPLAY e XAUTHORITY da sessão gráfica, lidos do processo do X (o agente roda como root).
sub ambiente_x {
    my ($disp, $auth) = (':0', undef);
    opendir(my $dh, '/proc') or return ($disp, $auth);
    for my $pid (grep { /^\d+$/ } readdir $dh) {
        open my $f, '<', "/proc/$pid/cmdline" or next;
        my $c = do { local $/; <$f> };
        close $f;
        next unless defined $c;
        my @a = split /\0/, $c;
        next unless @a && $a[0] =~ m{(?:^|/)X(?:org)?$};
        for my $i (0 .. $#a) {
            $auth = $a[$i + 1] if $a[$i] eq '-auth' && $i < $#a;
            $disp = $a[$i] if $a[$i] =~ /^:\d+$/;
        }
        last;
    }
    closedir $dh;
    $auth = '/root/.Xauthority' if !defined $auth && -e '/root/.Xauthority';
    return ($disp, $auth);
}

# Roda o xdotool na sessão do caixa (até 5 s). Devolve (código, saída).
sub xdotool {
    my @args = @_;
    my ($disp, $auth) = ambiente_x();
    local $ENV{DISPLAY} = $disp;
    local $ENV{XAUTHORITY} = $auth if defined $auth;
    my $saida = '';
    my $ok = eval {
        local $SIG{ALRM} = sub { die "tempo esgotado\n" };
        alarm 5;
        open(my $p, '-|', 'xdotool', @args) or die "xdotool: $!\n";
        $saida = do { local $/; <$p> };
        close $p;
        alarm 0;
        1;
    };
    alarm 0;
    return (-1, $@) unless $ok;
    $saida = '' unless defined $saida;
    $saida =~ s/\s+$//;
    return ($? >> 8, $saida);
}

sub janela_ativa {
    my ($c, $nome) = xdotool('getactivewindow', 'getwindowname');
    return $c == 0 ? $nome : undef;
}

# PDV normal: a tela em que o caixa pede a senha do fiscal (formulário TfrmAutenticarUsuario do
# AcruxPDV), reconhecida pelo nome da janela ativa. Lida no máximo a cada 2 s.
my $JANELA_SENHA_FISCAL = qr/autentica|senha|supervis|fiscal|autoriza/i;
my ($janela_lida_em, $janela_pdv) = (0, undef);
sub pede_senha_fiscal { my ($nome) = @_; return defined $nome && $nome =~ $JANELA_SENHA_FISCAL ? 1 : 0 }
sub condicoes_pdv {
    if (time - $janela_lida_em >= 2) { $janela_lida_em = time; $janela_pdv = janela_ativa() }
    return pede_senha_fiscal($janela_pdv) ? { fiscal => 'O caixa está pedindo a senha do fiscal' } : {};
}

# Balança de conferência no pagamento (selfcheckout.log):
#   PagamentoAntes 4: PesoBalanca X UltimoPesoTotal Y Tolerancia T -> antes de pagar, peso diferente
#     do registrado: o AcruxPDV trava com "Aguarde pela operadora, -2,150 Kg".
#   PagamentoApos 1: ... PesoLiquido L PesoTolerancia T -> depois de pagar, espera a balança
#     esvaziar (repete a cada 2s). PagamentoApos 2 (operador liberou) ou TaraBalancaConferencia encerra.
#   PesoBalanca -1000 = leitura instável, não muda nada.
# Item com peso fora da tolerância (selfcheckout.log). Caminho normal de um item:
#   0 (leu o código) -> 1/2/3 (espera o peso mudar) -> 7 ou 8 (mudou) -> 12/13/14 (confere).
# Quando não confere, o AcruxPDV para com "Aguarde pela operadora, 0,202 Kg":
#   11: ... PesoBalanca 0,705 UltimoPesoTotal 0,015 ... TentativaLeitura 16
#   14: PesoTolerancia 0,099 PesoBalanca 0,69 PesoCadastro 0,488   (diferença 0,202)
# e só segue quando alguém resolve: 15, 16 e 17 no mesmo segundo. A espera é entre o 14 e o 15:
# avisa depois de 2 x SEGUNDOS_PESO (mínimo 30 s). 15/16/17, próximo item, pagamento ou fim da venda encerram.
sub conferir_peso_item {
    my ($l, $ev, $passo, $linha, $agora) = @_;
    if ($ev eq 'VenderItemApos' && $passo == 14) {
        my ($pb, $pc, $tol) = map { valor_log($linha, $_) } qw(PesoBalanca PesoCadastro PesoTolerancia);
        return unless defined $pb && defined $pc && defined $tol && $pb > -999;
        my $dif = $pb - $pc;
        $l->{peso_item} = [ ($l->{peso_item} ? $l->{peso_item}[0] : $agora), $dif ] if abs($dif) > $tol + 1e-9;
    } elsif (($ev eq 'VenderItemApos' && ($passo == 0 || $passo == 7 || $passo == 8 || ($passo >= 15 && $passo <= 17)))
             || $ev =~ /^(Pagamento|VendaCancelar|TaraBalanca)/) {
        $l->{peso_item} = undef;
    }
}

sub conferir_peso_pagamento {
    my ($l, $ev, $passo, $linha, $agora) = @_;
    my $resto = (split /:/, $linha, 4)[-1];
    my %v;
    while ($resto =~ /(\w+) (-?\d+(?:,\d+)?)/g) { my ($k, $x) = ($1, $2); $x =~ tr/,/./; $v{$k} = $x + 0 }
    my $bal = defined $v{PesoBalanca} ? $v{PesoBalanca} : 0;
    if ($ev eq 'PagamentoAntes' && $passo >= 4 && defined $v{UltimoPesoTotal}) {
        my $dif = $bal - $v{UltimoPesoTotal};
        my $tol = defined $v{Tolerancia} ? $v{Tolerancia} : 0.05;
        if ($bal > -999 && abs($dif) > $tol + 1e-9) {
            $l->{peso_pagto} = ['antes', $agora, $dif] unless $l->{peso_pagto} && $l->{peso_pagto}[0] eq 'antes';
            $l->{peso_pagto}[2] = $dif;
        } else { $l->{peso_pagto} = undef }
    } elsif ($ev eq 'PagamentoApos' && $passo == 1 && defined $v{PesoLiquido}) {
        return if $bal <= -999;
        my $liq = $v{PesoLiquido};
        my $tol = defined $v{PesoTolerancia} ? $v{PesoTolerancia} : 0.02;
        if (abs($liq) > $tol + 1e-9) {
            $l->{peso_pagto} = ['apos', $agora, $liq] unless $l->{peso_pagto} && $l->{peso_pagto}[0] eq 'apos';
            $l->{peso_pagto}[2] = $liq;
        } else { $l->{peso_pagto} = undef }
    } elsif (($ev eq 'PagamentoApos' && $passo >= 2) || $ev eq 'TaraBalancaConferencia'
             || $ev eq 'VenderItemApos' || $ev =~ /^VendaCancelar/) {
        $l->{peso_pagto} = undef;
    }
}

# ---- PDV normal: abertura/fechamento do caixa, operadora e venda pela fila de saída
# O AcruxPDV grava cada movimento em cache/output/AAAA-MM-DD/<sequência> (compactado com zlib),
# com linhas "60|seq|mtOperacao|operador|DDMMAAAAhhmmss|...": mtAbrirCaixa, mtCupomFiscal (venda
# começou), mtFinalizadora... (pagou), mtCancelarCupom, mtFecharCaixa, mtEncerrarTurno.
my $TEM_ZLIB = eval { require Compress::Zlib; 1 } ? 1 : 0;

sub ler_registro_fila {
    my ($caminho) = @_;
    return () unless $TEM_ZLIB;
    my $tam = -s $caminho;
    return () if !defined $tam || $tam > 20000;  # os grandes são lotes de documentos repetidos
    open my $fh, '<:raw', $caminho or return ();
    my $b = do { local $/; <$fh> };
    close $fh;
    my $texto;
    for my $marca ("\x78\x9c", "\x78\xda", "\x78\x01") {
        my $i = index($b, $marca);
        next if $i < 0;
        $texto = Compress::Zlib::uncompress(substr($b, $i));
        last if defined $texto;
    }
    return () unless defined $texto;
    my @ops;
    for my $linha (split /\r?\n/, $texto) {
        next unless $linha =~ /^60\|(\d+)\|(mt\w+)\|(\d*)\|(\d{14})/;
        my ($seq, $op, $operador, $h) = ($1, $2, $3, $4);
        push @ops, [ substr($h, 4, 4) . substr($h, 2, 2) . substr($h, 0, 2) . substr($h, 8), $seq, $op, $operador ];
    }
    return @ops;
}

# Nome de cada operador(a) pelo código, da tabela de usuários que o AcruxPDV recebe do servidor da
# Acrux: arquivos em cache/input com "tb_usuario.pdv" no cabeçalho e o conteúdo compactado (zlib),
# linhas "código|NOME COMPLETO|apelido|...". Só usa as duas primeiras colunas (as outras têm dados
# de acesso e não saem daqui). Nomes de arquivo em ordem de chegada: o mais novo vale.
# Confere arquivos novos a cada 5 min. O texto é latin-1 (bytes = caracteres para o JSON::PP).
# novos = achados e ainda não confirmados pelo painel (o laço principal manda; ver "Nomes de operadoras").
my %OPERADORES = (nomes => {}, novos => {}, ultimo => '', proxima => 0, tentar_em => 0);
sub nome_operador {
    my ($codigo) = @_;
    if ($TEM_ZLIB && time >= $OPERADORES{proxima}) {
        $OPERADORES{proxima} = time + 300;
        my $pasta = "$PASTA_ACRUX/cache/input";
        if (opendir my $dh, $pasta) {
            my @novos = sort grep { !/^\./ && $_ gt $OPERADORES{ultimo} } readdir $dh;
            closedir $dh;
            for my $nome (@novos) {
                open my $fh, '<:raw', "$pasta/$nome" or next;
                read $fh, my $cab, 120;
                if (index($cab // '', 'tb_usuario.') < 0) { close $fh; next }
                seek $fh, 0, 0;
                my $b = do { local $/; <$fh> };
                close $fh;
                for my $marca ("\x78\x9c", "\x78\xda", "\x78\x01") {
                    my $i = index($b, $marca);
                    next if $i < 0;
                    my $texto = Compress::Zlib::uncompress(substr($b, $i));
                    next unless defined $texto;
                    for (split /\r?\n/, $texto) {
                        my ($cod, $nome_op) = split /\|/, $_, 3;
                        next unless defined $nome_op && $cod =~ /^\d+$/;
                        $nome_op =~ s/^\s+|\s+$//g;
                        next unless length $nome_op;
                        $nome_op = substr($nome_op, 0, 60);
                        next if ($OPERADORES{nomes}{$cod} // '') eq $nome_op;
                        $OPERADORES{nomes}{$cod} = $OPERADORES{novos}{$cod} = $nome_op;
                    }
                    last;
                }
            }
            $OPERADORES{ultimo} = $novos[-1] if @novos;
        }
    }
    return $OPERADORES{nomes}{$codigo};
}

sub aplicar_op_fila {
    my ($l, $op, $operador) = @_;
    if ($op eq 'mtAbrirCaixa') { $l->{fila_estado} = 'livre'; $l->{fila_operador} = $operador || undef }
    elsif ($op eq 'mtFecharCaixa' || $op eq 'mtEncerrarTurno') { $l->{fila_estado} = 'fechado'; $l->{fila_operador} = undef }
    elsif ($op eq 'mtCupomFiscal') { $l->{fila_estado} = 'em_venda'; $l->{fila_operador} = $operador if $operador }
    elsif ($op =~ /^mtFinalizadora/ || $op eq 'mtCancelarCupom') { $l->{fila_estado} = 'livre' if ($l->{fila_estado} || '') ne 'fechado' }
}

sub ordenar_ops { return sort { $a->[0] cmp $b->[0] || $a->[1] <=> $b->[1] } @_ }

sub ler_fila {
    my ($l) = @_;
    my $base = "$PASTA_ACRUX/cache/output";
    return unless -d $base;
    my $hoje = strftime('%Y-%m-%d', localtime);
    if (($l->{fila_dia} || '') ne $hoje) { $l->{fila_dia} = $hoje; $l->{fila_vistos} = {} }
    if (!defined $l->{fila_estado}) {
        # Início: o último estado de um dia anterior (caixa aberto de um dia para o outro).
        if (opendir(my $dh, $base)) {
            my @dias = sort grep { /^\d{4}-\d{2}-\d{2}$/ && $_ lt $hoje } readdir $dh;
            closedir $dh;
            if (@dias && opendir(my $d2, "$base/$dias[-1]")) {
                my @nomes = sort grep { /^\d+$/ } readdir $d2;
                closedir $d2;
                @nomes = @nomes[-60 .. -1] if @nomes > 60;
                aplicar_op_fila($l, $_->[2], $_->[3]) for ordenar_ops(map { ler_registro_fila("$base/$dias[-1]/$_") } @nomes);
            }
        }
        $l->{fila_estado} = 'fechado' unless defined $l->{fila_estado};
    }
    opendir(my $dh, "$base/$hoje") or return;
    my @novos = sort grep { /^\d+$/ && !$l->{fila_vistos}{$_} } readdir $dh;
    closedir $dh;
    my @ops;
    for my $n (@novos) { $l->{fila_vistos}{$n} = 1; push @ops, ler_registro_fila("$base/$hoje/$n") }
    aplicar_op_fila($l, $_->[2], $_->[3]) for ordenar_ops(@ops);
}

# PDV normal: sem trace e sem selfcheckout.log, o estado vem da fila de saída.
sub usa_fila {
    my ($l) = @_;
    return !tem_trace($l) && defined $l->{fila_estado} && !-e "$l->{pasta}/selfcheckout.log";
}

sub status_leitor {
    my ($l) = @_;
    return $l->{fila_estado} if usa_fila($l);
    unless (tem_trace($l)) {
        # Venda abandonada/cancelada nem sempre deixa marca: parada há muito tempo = livre.
        $l->{status_selfck} = 'livre'
            if $l->{status_selfck} ne 'livre' && time - $l->{ultimo_mov_venda} > $l->{limite_venda_parada};
        return $l->{status_selfck};
    }
    my $o = $l->{ops};
    return 'pagamento' if $o->{opPagamento} || $o->{opImprimindoPagamento};
    return 'em_venda' if $o->{opVendaAberta};
    return 'fechado' if $o->{opCaixaFechado};
    return 'livre';
}

# "Retire os produtos" parado há SEGUNDOS_RETIRE_LEITURA (1.28.4): o AcruxPDV só repete a leitura
# a cada 2 s esperando a balança esvaziar, então dá para ler (só ler: zerar continua só com o self livre).
my $SEGUNDOS_RETIRE_LEITURA = 120;
sub parado_em_retire {
    my ($l) = @_;
    my $p = $l && $l->{peso_pagto};
    return $p && $p->[0] eq 'apos' && time - $p->[1] >= $SEGUNDOS_RETIRE_LEITURA ? 1 : 0;
}

sub condicoes {
    my ($l) = @_;
    my %c;
    my $agora = time;
    if (defined $l->{chamado_desde}) {
        if ($agora - $l->{chamado_desde} > 600) { $l->{chamado_desde} = undef }  # sem sinal de fim em 10 min
        else { $c{chamado} = 'O self pediu atendimento do fiscal' }
    }
    # 15 min sem fim (o mais longo visto foi 22 min): não segura o alerta para sempre.
    $l->{cancelamento_desde} = undef if defined $l->{cancelamento_desde} && $agora - $l->{cancelamento_desde} > 900;
    $c{cancelamento} = 'Cliente cancelando um item (precisa do fiscal)' if defined $l->{cancelamento_desde};
    $c{fiscal} = $ACOES_FISCAL{$l->{mt}} || 'O caixa está pedindo a senha do fiscal' if $l->{ops}{opAutenticacao};
    $c{peso} = sprintf('Peso na balança diferente do esperado há %ds', $agora - $l->{peso_desde})
        if defined $l->{peso_desde} && $agora - $l->{peso_desde} >= $l->{limite_peso};
    $l->{peso_item} = undef if $l->{peso_item} && $agora - $l->{peso_item}[0] > 900;  # 15 min sem fim
    if (my $pi = $l->{peso_item}) {
        # Espera igual à da balança que não esvazia: com 15 s piscava em quem resolve sozinho (18-20 s).
        my $espera_item = $l->{limite_peso} * 2 > 30 ? $l->{limite_peso} * 2 : 30;
        if ($agora - $pi->[0] >= $espera_item) {
            (my $kg = sprintf('%+.3f', $pi->[1])) =~ tr/./,/;
            $c{peso} = sprintf('Peso do item diferente do cadastro (%s kg) há %ds: aguarda o fiscal', $kg, $agora - $pi->[0]);
        }
    }
    $l->{peso_pagto} = undef if $l->{peso_pagto} && $agora - $l->{peso_pagto}[1] > 900;  # 15 min sem fim
    if (my $p = $l->{peso_pagto}) {
        my ($fase, $desde, $kg) = @$p;
        (my $kg_txt = sprintf('%.3f', $kg)) =~ tr/./,/;
        my $espera = $l->{limite_peso} * 2 > 30 ? $l->{limite_peso} * 2 : 30;
        if ($fase eq 'antes') {
            $c{peso} = "Peso diferente no pagamento ($kg_txt kg): aguarda o fiscal";
        } elsif ($agora - $desde >= $espera) {
            $c{peso} = sprintf('Balança não esvaziou após o pagamento (%s kg) há %ds', $kg_txt, $agora - $desde);
        }
    }
    $c{mensagem} = sprintf('Mensagem aberta na tela há %ds sem resposta', $agora - $l->{dialogo_desde})
        if defined $l->{dialogo_desde} && $agora - $l->{dialogo_desde} >= $l->{limite_msg};
    # Balança ficou com peso na tara do fim da venda (30 min sem tara nem venda: solta o aviso).
    $l->{balanca_com_peso} = undef if $l->{balanca_com_peso} && $agora - $l->{balanca_com_peso}[0] > 1800;
    if (my $b = $l->{balanca_com_peso}) {
        if ($b->[1] < 0) {
            # Mais leve que o zero: o cliente tirou muitas sacolas do suporte que fica em cima da
            # balança (todas as lojas menos a 24). A próxima venda para pedindo o fiscal.
            (my $kg = sprintf('%.3f', -$b->[1])) =~ tr/./,/;
            # Reiniciar a balança ou o self não zera (testado em 1-56 e 22-12): só o botão da torre.
            $c{balanca} = "A balança ficou $kg kg mais leve depois da venda: no caixa, aperte 2 vezes o botão 1 "
                . 'da torre da balança de conferência (senão a próxima venda vai parar pedindo o fiscal)';
        } else {
            (my $kg = sprintf('%+.3f', $b->[1])) =~ tr/./,/;
            $c{balanca} = "A tara do fim da venda ficou com $kg kg: tare com a balança vazia (código de tara)";
        }
    }
    # Cartão recusado de novo na mesma compra: o cliente está travado no self.
    # 10 min sem outra recusa nem fim de venda: o cliente já foi embora.
    my $r = $l->{recusas};
    @$r = () if @$r && $agora - $r->[-1][0] > 600;
    $c{pagamento} = sprintf('Cartão recusado %d vezes nesta compra (código %s)', scalar(@$r), $r->[-1][1]) if @$r >= 2;
    # Cartão aprovado e a venda não terminou: o self fica em "Pagamento do documento iniciado"
    # com R$ 0,00 até alguém clicar OK e apertar Espaço. 3 h sem fim: não segura para sempre.
    $l->{tef_aprovado} = undef if $l->{tef_aprovado} && $agora - $l->{tef_aprovado}[0] > 3 * 3600;
    # Só depois de o AcruxPDV reiniciar: aprovação demorada sem reinício é comum (impressão,
    # nota) e resolve sozinha; com reinício o self não sai do R$ 0,00 sem alguém (em 14 dias,
    # 7 casos em 29 selfs, parados de 3,5 a 78 min). Espera curta para a tela voltar.
    # Conta do primeiro reinício depois da aprovação (o fiscal às vezes reinicia de novo).
    my ($reinicio) = $l->{tef_aprovado} ? grep { $_ > $l->{tef_aprovado}[0] } @{ $l->{reinicios} } : ();
    $c{pagamento_preso} = 'O caixa reiniciou com o cartão já aprovado (há ' . duracao_curta($agora - $l->{tef_aprovado}[0])
        . '): no self, clique OK e aperte Espaço'
        if $reinicio && $agora - $reinicio >= $l->{limite_tef};
    # Balança de conferência sem responder em taras seguidas: a próxima venda começa sem tara.
    $l->{falhas_tara} = 0 if $l->{falhas_tara} && $agora - $l->{falha_tara_em} > 1800;
    $c{balanca_falha} = "A balança de conferência não respondeu em $l->{falhas_tara} taras seguidas: "
        . 'confira a balança e o cabo (se continuar, chame a TI)' if $l->{falhas_tara} >= 2;
    return \%c;
}

# ---------------------------------------------------------------- peso da balança de conferência
# O AcruxPDV só lê a balança de conferência quando precisa (item, pagamento, tara); com o self
# livre a porta fica quieta e dá para perguntar o peso direto (protocolo Toledo: ENQ ->
# STX "+000,335" ETX ou STX "0000,000" ETX, em kg; "III,III" = instável). A balança comum ele consulta sem parar: essa
# porta nunca é tocada. Só com o self livre; para se uma venda começar.
my $NAO_E_BALANCA = qr/print|impress|pinpad|gertec|ingenico|verifone|pax|bematech|epson|elgin|daruma|sweda|datalogic|magellan|scanner|leitor|honeywell|zebra|metrologic|symbol/i;

sub pid_acrux {
    opendir(my $d, '/proc') or return;
    for my $p (grep { /^\d+$/ } readdir $d) {
        open my $f, '<:raw', "/proc/$p/cmdline" or next;
        my $cmd = do { local $/; <$f> } // '';
        close $f;
        my ($exe) = split /\0/, $cmd;
        return $p if defined $exe && $exe =~ m{/AcruxPDV$};
    }
    return;
}

# /proc/tty/driver/serial: { '/dev/ttyS5' => bytes enviados }
sub tx_seriais {
    my %tx;
    open my $f, '<', '/proc/tty/driver/serial' or return \%tx;
    while (<$f>) { $tx{"/dev/ttyS$1"} = $2 if /^(\d+): .*\btx:(\d+)/ }
    close $f;
    return \%tx;
}

sub descricao_usb {
    my ($porta) = @_;
    (my $nome = $porta) =~ s{.*/}{};
    my $base = Cwd::realpath("/sys/class/tty/$nome/device/..") // return '';
    my @partes;
    for my $n ('manufacturer', 'product') {
        if (open my $f, '<', "$base/$n") { my $t = <$f> // ''; $t =~ s/\s+$//; push @partes, $t; close $f }
    }
    return join ' ', @partes;
}

# Manda ENQ e devolve a resposta crua ('' se ninguém respondeu). Não muda a configuração da porta.
sub perguntar_peso {
    my ($porta, $espera) = @_;
    $espera ||= 0.8;
    sysopen(my $fh, $porta, Fcntl::O_RDWR() | Fcntl::O_NOCTTY() | Fcntl::O_NONBLOCK()) or return undef;
    syswrite $fh, "\x05";
    my ($resp, $fim) = ('', Time::HiRes::time() + $espera);
    while (Time::HiRes::time() < $fim) {
        my $rin = '';
        vec($rin, fileno($fh), 1) = 1;
        next unless select(my $rout = $rin, undef, undef, 0.1);
        my $n = sysread $fh, my $buf, 64;
        $resp .= $buf if $n;
        last if $resp =~ /\x03$/;
    }
    close $fh;
    return $resp;
}

sub kg_conferencia {
    my ($resp) = @_;
    return undef unless defined $resp && $resp =~ /\x02([+-]?)([0-9I]{3,4}),([0-9I]{3})\x03/;
    my ($sinal, $int, $dec) = ($1, $2, $3);
    return 'instável' if "$int$dec" =~ /I/;
    return sprintf('%s%d,%s kg', $sinal eq '-' ? '-' : '', $int, $dec);
}

# Porta configurada (PORTA_BALANCA_CONFERENCIA) ou a que responder no formato da conferência.
sub achar_porta_conferencia {
    my ($conf) = @_;
    return ($conf->{PORTA_BALANCA_CONFERENCIA}, 'configurada') if $conf->{PORTA_BALANCA_CONFERENCIA};
    my $pid = pid_acrux() or return (undef, 'AcruxPDV não está aberto');
    my (%visto, @portas);
    opendir(my $d, "/proc/$pid/fd") or return (undef, 'sem acesso ao AcruxPDV');
    for my $fd (readdir $d) {
        my $alvo = Cwd::realpath("/proc/$pid/fd/$fd") // next;
        push @portas, $alvo if $alvo =~ m{^/dev/tty(S|USB|ACM)\d+$} && !$visto{$alvo}++;
    }
    my $antes = tx_seriais();
    Time::HiRes::sleep(1.5);
    my $depois = tx_seriais();
    for my $porta (sort @portas) {
        next if ($depois->{$porta} // 0) != ($antes->{$porta} // 0);  # em uso contínuo (balança comum)
        next if $porta !~ m{^/dev/ttyS} && descricao_usb($porta) =~ $NAO_E_BALANCA;  # impressora, pinpad, leitor
        # Às vezes a primeira pergunta fica sem resposta: até 3 tentativas por porta.
        for (1 .. 3) {
            my $resp = perguntar_peso($porta);
            last unless defined $resp;
            return ($porta, 'achada') if defined kg_conferencia($resp);
            Time::HiRes::sleep(0.3);
        }
    }
    return (undef, 'nenhuma porta respondeu como balança de conferência (portas do AcruxPDV: '
        . (join(', ', @portas) || '-') . ')');
}

# "Ler balança" pedido pelo painel (agente 1.28+): uma leitura, só com o self livre.
# O agente roda como nobody e as seriais são root:dialout: quem lê é o AJUDANTE
# (agente.pl ajudante-balanca, como root, iniciado pelo iniciar.sh). O agente deixa o número do
# pedido em $DIR_BALANCA/pedido e o ajudante responde em $DIR_BALANCA/resposta (JSON). O ajudante
# não recebe nada além desse número e só faz esta leitura.
my $DIR_BALANCA = '/var/run/painel-self';

# Lê a balança de conferência (precisa de root). Devolve { kg, texto, porta } (kg só quando leu um
# peso). A porta achada fica em $cache; se ela parar de responder, procura de novo uma vez.
sub ler_balanca_porta {
    my ($conf, $cache) = @_;
    require Cwd;
    require Fcntl;
    for my $volta (1, 2) {
        my ($porta, $como) = $cache->{porta} ? ($cache->{porta}, 'guardada') : achar_porta_conferencia($conf);
        return { texto => "Balança de conferência: $como" } unless $porta;
        for (1 .. 3) {
            my $kg = kg_conferencia(perguntar_peso($porta));
            if (defined $kg) {
                $cache->{porta} = $porta;
                return { porta => $porta, texto => 'Peso instável: espere o prato parar e leia de novo' } if $kg eq 'instável';
                (my $n = $kg) =~ s/ kg$//;
                $n =~ tr/,/./;
                return { porta => $porta, kg => 0 + $n, texto => $kg };
            }
            Time::HiRes::sleep(0.3);
        }
        # A porta guardada não respondeu: esquece e procura de novo (uma vez).
        return { porta => $porta, texto => "A balança de conferência não respondeu ($porta)" } if $como ne 'guardada';
        delete $cache->{porta};
    }
    return { texto => 'A balança de conferência não respondeu' };
}

# "Zerar balança" (agente 1.28.2+, como root): só com uma leitura estável antes; manda o comando
# "Z" do dispositivo de conferência Toledo (manual, 7.2: "Z" (5AH) zera o dispositivo, para
# qualquer valor dentro da capacidade) e lê de novo. Devolve a leitura depois, com zerou => true.
sub zerar_balanca_porta {
    my ($conf, $cache) = @_;
    # Nunca com compra passando (1.28.3): o próprio ajudante confere o self livre pelos logs e
    # desiste se uma venda começar entre a leitura e o "Z" (linha nova no selfcheckout.log).
    my $log = novo_arquivo("$conf->{PASTA_LOGS_ACRUX}/selfcheckout.log");
    ir_para_fim($log);
    my $l = novo_leitor($conf);
    atualizar_leitor($l);
    return { texto => 'Não zerei: o self não está livre (compra passando)' } unless status_leitor($l) eq 'livre';
    my $antes = ler_balanca_porta($conf, $cache);
    return { %$antes, texto => "Não zerei: $antes->{texto}" } unless defined $antes->{kg};
    my $porta = $antes->{porta};
    return { porta => $porta, texto => 'Não zerei: o self começou a ser usado' }
        if grep { /^\S+ (VenderItem|Pagamento|VendaCancelar|Tara)/ } linhas_novas($log);
    sysopen(my $fh, $porta, Fcntl::O_RDWR() | Fcntl::O_NOCTTY() | Fcntl::O_NONBLOCK())
        or return { porta => $porta, texto => "Não zerei: não abri $porta" };
    syswrite $fh, 'Z';
    close $fh;
    Time::HiRes::sleep(1.5);
    for (1 .. 5) {
        my $r = ler_balanca_porta($conf, $cache);
        return { %$r, zerou => JSON::PP::true } if defined $r->{kg};
        Time::HiRes::sleep(1);
    }
    return { porta => $porta, zerou => JSON::PP::true, texto => 'Mandei o zero, mas a balança não voltou estável' };
}

# ---------------------------------------------------------------- atualização pelo painel (1.29)
# RSA PKCS#1 v1.5 com SHA-256, conferido com a $CHAVE_ATUALIZACAO (só módulos que vêm com o Perl).
sub assinatura_valida {
    my ($dados, $b64) = @_;
    require MIME::Base64;
    require Digest::SHA;
    require Math::BigInt;
    my $sig = MIME::Base64::decode_base64($b64 // '');
    my $k = length($CHAVE_ATUALIZACAO) / 2;
    return 0 unless length($sig) == $k;
    my $n = Math::BigInt->new('0x' . $CHAVE_ATUALIZACAO);
    my $m = Math::BigInt->new('0x' . unpack('H*', $sig))->bmodpow(65537, $n);
    (my $hex = lc $m->as_hex) =~ s/^0x//;
    $hex = ('0' x (2 * $k - length $hex)) . $hex;
    my $t = '3031300d060960864801650304020105000420' . Digest::SHA::sha256_hex($dados);
    return $hex eq '0001' . ('ff' x ($k - length($t) / 2 - 3)) . '00' . $t ? 1 : 0;
}

# Motivo de NÃO instalar (undef = pode): sha256, assinatura, versão e sintaxe (perl -c).
sub conferir_agente {
    my ($dados, $assinatura, $sha256, $versao) = @_;
    require Digest::SHA;
    return 'arquivo vazio ou grande demais' if !length($dados // '') || length($dados) > 4 * 1024 * 1024;
    return 'o arquivo baixado não é o que o painel pediu (sha256)' if Digest::SHA::sha256_hex($dados) ne ($sha256 // '');
    return 'assinatura inválida: arquivo não foi assinado pela chave do Painel Self' unless assinatura_valida($dados, $assinatura);
    my ($v) = $dados =~ /\nmy \$VERSAO = '([^']+)'/;
    return "o arquivo não é a versão $versao" unless defined $v && (!defined $versao || $v eq $versao);
    # Arquivo novo e exclusivo (nunca segue link): o ajudante roda isto como root.
    require Fcntl;
    my $tmp = "/tmp/painel-self-sintaxe.$$." . int(rand(1e9)) . '.pl';
    sysopen(my $fh, $tmp, Fcntl::O_WRONLY() | Fcntl::O_CREAT() | Fcntl::O_EXCL() | Fcntl::O_NOFOLLOW(), 0600)
        or return "não gravei $tmp";
    binmode $fh;
    print {$fh} $dados;
    close $fh;
    my $ok = system("perl -c $tmp >/dev/null 2>&1") == 0;
    unlink $tmp;
    return $ok ? undef : 'arquivo com erro de sintaxe (perl -c)';
}

# Lê um arquivo comum (nunca segue link) do $DIR_BALANCA, que é do nobody.
sub ler_seguro {
    my ($caminho, $limite) = @_;
    require Fcntl;
    sysopen(my $fh, $caminho, Fcntl::O_RDONLY() | Fcntl::O_NOFOLLOW()) or return;
    binmode $fh;
    unless (-f $fh) { close $fh; return }
    my ($dados, $parte) = ('', '');
    while (sysread($fh, $parte, 65536)) {
        $dados .= $parte;
        if (length($dados) > ($limite || 4 * 1024 * 1024)) { close $fh; return }
    }
    close $fh;
    return $dados;
}

sub gravar_trocando {
    my ($destino, $dados, $modo) = @_;
    my $tmp = "$destino.trocando";
    open(my $fh, '>', $tmp) or return 0;
    binmode $fh;
    print {$fh} $dados;
    close $fh or return 0;
    chmod $modo, $tmp;
    return rename $tmp, $destino;
}

# Ajudante (root): confere de novo o novo.pl que o agente deixou e troca o agente.
sub instalar_atualizacao {
    my ($sha256) = @_;
    my $dados = ler_seguro("$DIR_BALANCA/novo.pl");
    my $assinatura = ler_seguro("$DIR_BALANCA/novo.sig", 4096);
    return { texto => 'o ajudante não leu o arquivo novo' } unless defined $dados && defined $assinatura;
    $assinatura =~ s/\s+//g;
    my ($versao) = $dados =~ /\nmy \$VERSAO = '([^']+)'/;
    my $erro = conferir_agente($dados, $assinatura, $sha256, $versao);
    return { texto => $erro } if $erro;
    my $anterior = ler_seguro($DESTINO_AGENTE) // return { texto => "não li $DESTINO_AGENTE" };
    gravar_trocando("$DESTINO_AGENTE.anterior", $anterior, 0644) or return { texto => 'não guardei a versão anterior' };
    gravar_trocando($DESTINO_AGENTE, $dados, 0755) or return { texto => "não gravei $DESTINO_AGENTE" };
    unlink "$DIR_BALANCA/novo.pl", "$DIR_BALANCA/novo.sig";
    return { ok => JSON::PP::true, versao => $versao, texto => "versão $versao instalada; reiniciando o agente" };
}

# Para o agente (só o agente: "perl /opt/painel-self/agente.pl", sem argumentos); o rodar.sh o
# inicia de novo em 5 s, já com o arquivo novo.
sub parar_agente {
    opendir(my $dh, '/proc') or return;
    for my $pid (grep { /^\d+$/ } readdir $dh) {
        open(my $fh, '<', "/proc/$pid/cmdline") or next;
        my $cmd = do { local $/; <$fh> } // '';
        close $fh;
        my @a = split /\0/, $cmd;
        kill 'TERM', $pid if @a == 2 && $a[0] =~ m{(^|/)perl$} && $a[1] eq $DESTINO_AGENTE;
    }
    closedir $dh;
}

# Ajudante (root), logo depois de trocar o agente: reinicia o agente e espera a versão nova avisar
# ("confirmado") que falou com o painel. Sem aviso em $ATUALIZACAO_CONFIRMA s, volta a anterior e
# deixa o motivo em "revertido" para ela mandar ao painel. Devolve 1 quando a versão nova ficou.
sub acompanhar_atualizacao {
    my ($pedido, $versao) = @_;
    unlink "$DIR_BALANCA/confirmado";
    parar_agente();
    my $fim = time + $ATUALIZACAO_CONFIRMA;
    while (time < $fim) {
        sleep 2;
        my $c = ler_seguro("$DIR_BALANCA/confirmado", 64);
        if (defined $c && $c =~ /^\Q$versao\E\s*$/) {
            registrar("Atualização: a versão $versao falou com o painel");
            return 1;
        }
    }
    registrar("Atualização: a versão $versao não falou com o painel em $ATUALIZACAO_CONFIRMA s; voltando a anterior");
    my $anterior = ler_seguro("$DESTINO_AGENTE.anterior");
    if (defined $anterior && gravar_trocando($DESTINO_AGENTE, $anterior, 0755)) {
        require Fcntl;
        my ($uid, $gid) = (getpwnam('nobody'))[2, 3];
        my $tmp = "$DIR_BALANCA/revertido.tmp";
        unlink $tmp;
        if (sysopen(my $fh, $tmp, Fcntl::O_WRONLY() | Fcntl::O_CREAT() | Fcntl::O_EXCL() | Fcntl::O_NOFOLLOW(), 0644)) {
            print {$fh} JSON::PP->new->utf8->encode({ pedido => 0 + $pedido, estado => 'revertido',
                texto => "a versão $versao não falou com o painel em $ATUALIZACAO_CONFIRMA s" });
            close $fh;
            chown $uid, $gid, $tmp;
            rename $tmp, "$DIR_BALANCA/revertido";
        }
    } else {
        registrar('Atualização: não consegui voltar a versão anterior');
    }
    parar_agente();
    return 0;
}

# ---- Vozes do self (1.30)
# '1 voz gravada', '3 vozes gravadas'.
sub qtd_vozes {
    my ($n, $adj) = @_;
    return $n == 1 ? ($adj ? "1 voz $adj" : '1 voz') : ($adj ? "$n vozes ${adj}s" : "$n vozes");
}

sub parece_mp3 {
    my ($d) = @_;
    return 0 unless defined $d && length($d) >= 4;
    return 1 if substr($d, 0, 3) eq 'ID3';
    my ($b0, $b1) = unpack('C2', $d);
    return $b0 == 0xff && ($b1 & 0xe0) == 0xe0 ? 1 : 0;
}

# sha256 de um arquivo comum (link ou ausente: undef).
sub sha256_voz {
    my ($caminho) = @_;
    return undef if -l $caminho || !-f $caminho;
    open(my $fh, '<', $caminho) or return undef;
    binmode $fh;
    my $d = do { local $/; <$fh> };
    close $fh;
    require Digest::SHA;
    return Digest::SHA::sha256_hex($d // '');
}

# Lista do painel [{nome, fonte, sha256}] conferida, ou undef.
sub validar_lista_vozes {
    my ($arquivos) = @_;
    return undef unless ref $arquivos eq 'ARRAY' && @$arquivos <= $VOZES_MAXIMO;
    my (@lista, %visto);
    for my $a (@$arquivos) {
        return undef unless ref $a eq 'HASH';
        my ($nome, $fonte, $sha) = map { defined $_ ? "$_" : '' } @{$a}{qw(nome fonte sha256)};
        return undef unless $nome =~ $NOME_VOZ && $fonte =~ $NOME_VOZ && $sha =~ /^[0-9a-f]{64}$/ && !$visto{$nome}++;
        push @lista, { nome => $nome, fonte => $fonte, sha256 => $sha };
    }
    return \@lista;
}

# Grava [[nome, sha256, dados]] na pasta resource do AcruxPDV (como root). Devolve {ok, texto}.
sub gravar_vozes {
    my ($baixados) = @_;
    require Digest::SHA;
    return { texto => "não achei $PASTA_ACRUX" } if !-d $PASTA_ACRUX || -l $PASTA_ACRUX;
    return { texto => "$PASTA_VOZES é um link: não gravo" } if -l $PASTA_VOZES;
    mkdir $PASTA_VOZES, 0755 unless -d $PASTA_VOZES;
    for my $b (@$baixados) {
        my ($nome, $sha, $dados) = @$b;
        return { texto => "a voz $nome não confere" }
            unless $nome =~ $NOME_VOZ && length($dados) <= $VOZES_LIMITE && Digest::SHA::sha256_hex($dados) eq $sha && parece_mp3($dados);
    }
    for my $b (@$baixados) {
        my ($nome, undef, $dados) = @$b;
        unlink "$PASTA_VOZES/$nome" if -l "$PASTA_VOZES/$nome";
        gravar_trocando("$PASTA_VOZES/$nome", $dados, 0644) or return { texto => "não gravei $PASTA_VOZES/$nome" };
    }
    return { ok => JSON::PP::true, texto => scalar(@$baixados) . " vozes gravadas em $PASTA_VOZES", gravados => scalar @$baixados };
}

# Ajudante (root): lê a lista e os arquivos que o agente deixou em $DIR_BALANCA, confere e grava.
sub instalar_vozes {
    my $pasta = "$DIR_BALANCA/vozes";
    my $texto = ler_seguro("$DIR_BALANCA/vozes.lista", 64 * 1024);
    my @baixados;
    my $erro;
    if (!defined $texto) {
        $erro = 'o ajudante não leu a lista de vozes';
    } else {
        for my $linha ((split /\n/, $texto)[0 .. ($VOZES_MAXIMO - 1)]) {
            next unless defined $linha && length $linha;
            if ($linha !~ /^([a-z0-9_]{1,48}\.mp3) ([0-9a-f]{64})\s*$/) { $erro = 'lista de vozes inválida'; last }
            my ($nome, $sha) = ($1, $2);
            my $dados = ler_seguro("$pasta/$nome", $VOZES_LIMITE);
            if (!defined $dados) { $erro = "o ajudante não leu a voz $nome"; last }
            push @baixados, [ $nome, $sha, $dados ];
        }
    }
    my $r = $erro ? { texto => $erro } : gravar_vozes(\@baixados);
    unlink "$DIR_BALANCA/vozes.lista";
    if (opendir(my $dh, $pasta)) { unlink map { "$pasta/$_" } grep { !/^\.\.?$/ } readdir $dh; closedir $dh }
    return $r;
}

# agente.pl ajudante-balanca (como root): atende os pedidos do agente (ver $DIR_BALANCA).
sub ajudante_balanca {
    my ($conf) = @_;
    die "O ajudante da balança precisa rodar como root.\n" if $>;
    require Fcntl;
    my ($uid, $gid) = (getpwnam('nobody'))[2, 3];
    die "Usuário nobody não existe.\n" unless defined $uid;
    die "$DIR_BALANCA é um link: não uso.\n" if -l $DIR_BALANCA;
    mkdir $DIR_BALANCA, 0700 unless -d $DIR_BALANCA;
    chown $uid, $gid, $DIR_BALANCA;
    chmod 0700, $DIR_BALANCA;
    registrar("Ajudante da balança ($VERSAO) esperando pedidos em $DIR_BALANCA");
    my $json = JSON::PP->new->utf8->canonical;
    my %cache;
    while (1) {
        my $arq = "$DIR_BALANCA/pedido";
        if (-f $arq && !-l $arq) {
            my $pedido = '';
            if (sysopen(my $fh, $arq, Fcntl::O_RDONLY() | Fcntl::O_NOFOLLOW())) { sysread $fh, $pedido, 128; close $fh }
            unlink $arq;
            if ($pedido =~ /^(\d{1,15})( Z| U ([0-9a-f]{64})| V)?\s*$/) {
                my ($n, $zerar, $sha) = ($1, $2, $3);
                my $vozes = defined $zerar && $zerar eq ' V';
                $zerar = undef if $vozes;
                my $r = eval { $vozes ? instalar_vozes() : $sha ? instalar_atualizacao($sha) : $zerar ? zerar_balanca_porta($conf, \%cache) : ler_balanca_porta($conf, \%cache) }
                    || { texto => 'Erro no ajudante: ' . substr($@ || '?', 0, 100) };
                $r->{pedido} = 0 + $n;
                # Escreve num arquivo novo (nunca segue link) e troca: o agente só vê a resposta inteira.
                my $tmp = "$DIR_BALANCA/resposta.$$";
                unlink $tmp;
                if (sysopen(my $fh, $tmp, Fcntl::O_WRONLY() | Fcntl::O_CREAT() | Fcntl::O_EXCL() | Fcntl::O_NOFOLLOW(), 0644)) {
                    print {$fh} $json->encode($r);
                    close $fh;
                    rename $tmp, "$DIR_BALANCA/resposta" or unlink $tmp;
                }
                registrar("Pedido $n: $r->{texto}" . ($r->{porta} ? " ($r->{porta})" : ''));
                # Atualização instalada: reinicia o agente e confere; deu certo, sai para o
                # balanca.sh iniciar o ajudante já com o código novo.
                if ($sha && $r->{ok} && acompanhar_atualizacao($n, $r->{versao})) {
                    registrar("Ajudante: reiniciando na versão $r->{versao}");
                    exit 0;
                }
            }
        }
        Time::HiRes::sleep(0.5);
    }
}

# agente.pl peso [segundos]: peso da balança de conferência agora (ou a cada 1 s por N s).
sub peso_conferencia {
    my ($conf, $segundos) = @_;
    require Cwd;
    require Fcntl;
    my $l = novo_leitor($conf);
    atualizar_leitor($l);
    die "O self não está livre: o AcruxPDV usa a balança de conferência na venda. Tente com ele livre.\n"
        unless status_leitor($l) eq 'livre';
    my ($porta, $como) = achar_porta_conferencia($conf);
    die "Balança de conferência: $como\n" unless $porta;
    print "Balança de conferência: $porta ($como)\n";
    # Venda começando (item, pagamento, cancelamento, tara) no selfcheckout.log: para na hora.
    # As linhas do leitor (LeitorOptico) aparecem com o self parado e não contam.
    my $log = novo_arquivo("$conf->{PASTA_LOGS_ACRUX}/selfcheckout.log");
    ir_para_fim($log);
    my ($inicio, $anterior) = (time, '');
    while (1) {
        die "O self começou a ser usado: parei de consultar a balança.\n"
            if grep { /^\S+ (VenderItem|Pagamento|VendaCancelar|Tara)/ } linhas_novas($log);
        my $kg = kg_conferencia(perguntar_peso($porta)) // 'sem resposta';
        if ($kg ne $anterior || !$segundos) {
            print strftime('%H:%M:%S', localtime), "  $kg\n";
            $anterior = $kg;
        }
        return if time - $inicio >= $segundos;
        sleep 1;
    }
}

# ---------------------------------------------------------------- turnos
# Turno do PDV normal: da abertura (mtAbrirCaixa) ao encerramento (mtFecharCaixa/mtEncerrarTurno),
# pela fila de saída do dia (cache/output/AAAA-MM-DD). O código que vem no encerramento é de quem
# fechou (às vezes o fiscal), por isso a operadora sai de cada nota (<infCpl>), não da fila.
# Hoje: guarda o que já leu de cada arquivo (a fila só cresce).
my %CACHE_TURNO = (dia => '', arquivos => {});
sub eventos_turno {
    my ($dia) = @_;
    my $pasta = "$PASTA_ACRUX/cache/output/$dia";
    opendir(my $dh, $pasta) or return ();
    my @nomes = grep { /^\d+$/ } readdir $dh;
    closedir $dh;
    my $hoje = strftime('%Y-%m-%d', localtime) eq $dia;
    if ($hoje && $CACHE_TURNO{dia} ne $dia) { %CACHE_TURNO = (dia => $dia, arquivos => {}) }
    my @ev;
    for my $nome (@nomes) {
        my $lista = $hoje ? $CACHE_TURNO{arquivos}{$nome} : undef;
        if (!$lista) {
            $lista = [];
            for my $o (ler_registro_fila("$pasta/$nome")) {
                my $tipo = $o->[2] eq 'mtAbrirCaixa' ? 'A' : ($o->[2] eq 'mtFecharCaixa' || $o->[2] eq 'mtEncerrarTurno') ? 'F' : next;
                my $h = $o->[0];  # AAAAMMDDhhmmss
                my $ms = eval { 1000 * timelocal(substr($h, 12, 2), substr($h, 10, 2), substr($h, 8, 2), substr($h, 6, 2), substr($h, 4, 2) - 1, substr($h, 0, 4)) };
                push @$lista, [$ms, $tipo] if defined $ms;
            }
            $CACHE_TURNO{arquivos}{$nome} = $lista if $hoje;
        }
        push @ev, @$lista;
    }
    return sort { $a->[0] <=> $b->[0] } @ev;
}

# [operadora, abertura, encerramento, notas, valor, 1ª nota, última nota] por turno e operadora
# (horários em ms; abertura null = caixa já estava aberto no começo do dia ou sem registro;
# encerramento null = turno ainda aberto). Notas fora de qualquer turno: abertura e
# encerramento null.
sub turnos_do_dia {
    my ($dia, $notas) = @_;
    my (@int, $aberto);
    for my $e (eventos_turno($dia)) {
        if ($e->[1] eq 'A') { $aberto = $e->[0] unless defined $aberto; next }
        if (defined $aberto) { push @int, [$aberto, $e->[0]]; $aberto = undef }
        elsif (!@int || $e->[0] - $int[-1][1] > 120000) { push @int, [undef, $e->[0]] }  # fecharCaixa + encerrarTurno juntos = um só
    }
    push @int, [$aberto, undef] if defined $aberto;
    my %g;
    for my $x (@$notas) {
        my ($v, $op, $ms) = @$x;
        my $i = -1;
        if (defined $ms) {
            for my $k (0 .. $#int) {
                my $lo = defined $int[$k][0] ? $int[$k][0] : ($k ? $int[$k - 1][1] : 0);
                my $hi = $int[$k][1];
                if ($ms >= $lo && (!defined $hi || $ms <= $hi)) { $i = $k; last }
            }
        }
        my $t = ($g{"$i|$op"} ||= [$op, $i >= 0 ? $int[$i][0] : undef, $i >= 0 ? $int[$i][1] : undef, 0, 0, $ms, $ms]);
        $t->[3]++;
        $t->[4] += $v;
        $t->[5] = $ms if defined $ms && (!defined $t->[5] || $ms < $t->[5]);
        $t->[6] = $ms if defined $ms && (!defined $t->[6] || $ms > $t->[6]);
    }
    return [ map { [0 + $_->[0], $_->[1], $_->[2], 0 + $_->[3], 0 + sprintf('%.2f', $_->[4]), $_->[5], $_->[6]] } values %g ];
}

# ---------------------------------------------------------------- histórico
# Relê um dia do que o AcruxPDV guardou (só lê, não muda nada no caixa):
#  - vendas e valor pelas NFC-e autorizadas (documento/nf-e/gerada/AAAAMMDD/NFCe), e por
#    operadora: o código dela é o 4º número do <infCpl> da nota (loja.pdv.x.OPERADORA.x);
#  - "Self chamou o fiscal": pares EnviarAlerta -> RemoverAlerta do app_DDMMAA.log.
# $t é qualquer horário daquele dia. Devolve undef se não há nada daquele dia.
sub historico_do_dia {
    my ($conf, $t) = @_;
    my @lt = localtime $t;
    my %item = (dia => strftime('%Y-%m-%d', @lt), vendas => undef, total => undef, chamados => [],
                contingencia => undef, valorContingencia => undef);
    my $pasta = "$PASTA_ACRUX/documento/nf-e/gerada/" . strftime('%Y%m%d', @lt) . '/NFCe';
    if (opendir(my $dh, $pasta)) {
        my %notas;
        # Contingência: vendas sem nota autorizada, uma vez cada (ver chave_venda).
        my (%venda_aut, %cont);
        for my $nome (grep { /-nfe\.xml$/ } readdir $dh) {
            open my $f, '<:raw', "$pasta/$nome" or next;
            my $xml = do { local $/; <$f> };
            close $f;
            my ($n) = $xml =~ /<nNF>(\d+)<\/nNF>/;
            my ($v) = $xml =~ /<vNF>([\d.]+)<\/vNF>/;
            my $venda = chave_venda($xml, $nome);
            if (index($xml, '<cStat>100</cStat>') >= 0 && defined $n && $n ne '0') {
                $venda_aut{$venda} = 1;
                my ($cpl) = $xml =~ /<infCpl>([^<]*)<\/infCpl>/;
                my $op = (defined $cpl && $cpl =~ /^\d+\.\d+\.\d+\.(\d{1,9})\./) ? 0 + $1 : 0;
                my $ms;
                if ($xml =~ /<dhEmi>(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/) {
                    $ms = eval { 1000 * timelocal($6, $5, $4, $3, $2 - 1, $1) };
                }
                $notas{$n} = [$v || 0, $op, $ms];
            } else {
                $cont{$venda} = $v || 0;
            }
        }
        closedir $dh;
        delete @cont{ keys %venda_aut };
        my $n_cont = scalar keys %cont;
        my $v_cont = 0;
        $v_cont += $_ for values %cont;
        my $soma = 0;
        my %por_op;  # código da operadora -> [notas, valor]
        for my $x (values %notas) {
            $soma += $x->[0];
            my $o = ($por_op{ $x->[1] } ||= [0, 0]);
            $o->[0]++;
            $o->[1] += $x->[0];
        }
        $item{vendas} = 0 + scalar keys %notas;
        $item{total} = 0 + sprintf('%.2f', $soma);
        $item{operadoras} = { map { ("$_" => [0 + $por_op{$_}[0], 0 + sprintf('%.2f', $por_op{$_}[1])]) } keys %por_op };
        $item{turnos} = turnos_do_dia($item{dia}, [ values %notas ]);
        $item{contingencia} = 0 + $n_cont;
        $item{valorContingencia} = 0 + sprintf('%.2f', $v_cont);
    }
    if (my @banco = vendas_banco($conf, $item{dia})) {
        # O banco é exato (igual à Redução Z): substitui as vendas/total das notas.
        ($item{vendas}, $item{total}) = @banco;
        $item{fonte} = 'banco';
    }
    my $arq = "$conf->{PASTA_LOGS_ACRUX}/app_" . strftime('%d%m%y', @lt) . '.log';
    if (open my $f, '<', $arq) {
        # Nem todo caixa registra o RemoverAlerta: sem ele o chamado vai sem fim (conta no total,
        # fica fora do tempo de espera). EnviarAlerta repetido em menos de 1 min é o mesmo chamado.
        my ($aberto, $ultimo_envio);
        while (my $linha = <$f>) {
            next unless index($linha, 'Alerta') >= 0;
            $linha =~ s/[\r\n]+$//;
            my @c = split /\t/, $linha;
            next unless ($c[0] || '') =~ m{^(\d\d)/(\d\d)/(\d{4}) (\d\d):(\d\d):(\d\d)};
            my $ms = 1000 * timelocal($6, $5, $4, $1, $2 - 1, $3);
            my %campos = map { $_ => 1 } @c;
            if ($campos{EnviarAlerta}) {
                if (defined $aberto && $ms - $ultimo_envio >= 60000) { push @{ $item{chamados} }, [0 + $aberto, undef]; $aberto = undef }
                $aberto = $ms unless defined $aberto;
                $ultimo_envio = $ms;
            } elsif ($campos{RemoverAlerta} && defined $aberto) {
                push @{ $item{chamados} }, [0 + $aberto, 0 + $ms];
                $aberto = undef;
            }
        }
        close $f;
        push @{ $item{chamados} }, [0 + $aberto, undef] if defined $aberto;
    }
    return (defined $item{vendas} || @{ $item{chamados} }) ? \%item : undef;
}

# ---------------------------------------------------------------- diagnóstico
sub diagnostico {
    my ($conf, $seg) = @_;
    printf "Loja %s, PDV %s | logs em %s\n", $conf->{LOJA} || '?', $conf->{PDV} || '?', $conf->{PASTA_LOGS_ACRUX};
    my $l = novo_leitor($conf);
    my $fim = time + $seg;
    my $anterior = '';
    while (1) {
        atualizar_leitor($l);
        my $c = condicoes($l);
        my $al = join(', ', map { "$_: $c->{$_}" } sort keys %$c) || '-';
        my $total = total_dia($l);
        my $atual = sprintf('[%s] status=%s vendas=%d total=%s alertas=%s | op=[%s] mt=[%s]',
            tem_trace($l) ? 'trace' : 'sem trace: selfcheckout + XML das NFC-e',
            status_leitor($l), vendas_dia($l), defined $total ? sprintf('%.2f', $total) : '?', $al,
            join(' ', sort keys %{ $l->{ops} }), $l->{mt});
        if ($atual ne $anterior) { print strftime('%H:%M:%S', localtime), " $atual\n"; $anterior = $atual }
        last if time >= $fim;
        sleep 1;
    }
}

# ---------------------------------------------------------------- agente
sub principal {
    my $conf = ler_conf();
    if (@ARGV && $ARGV[0] eq 'diagnostico') { return diagnostico($conf, $ARGV[1] || 0) }
    if (@ARGV && $ARGV[0] eq 'fiscal') {
        # Só mostra a situação fiscal de hoje (notas sem autorização e erros de envio).
        my $l = novo_leitor($conf);
        atualizar_leitor($l);
        my $f = fiscal($l);
        my $hora = sub { $_[0] ? strftime('%H:%M:%S', localtime($_[0] / 1000)) : '-' };
        printf "autorizadas=%d  pendentes=%d (desde %s)  erros de envio=%d (ultimo %s)\n",
            $f->{autorizadas}, $f->{pendentes}, $hora->($f->{pendenteDesde}), $f->{errosEnvio}, $hora->($f->{ultimoErro});
        return;
    }
    if (@ARGV && $ARGV[0] eq 'estado') {
        # Só mostra o estado que o agente enviaria (não envia nada).
        my $l = novo_leitor($conf);
        atualizar_leitor($l);
        printf "estado=%s  fonte=%s  operador=%s  vendas=%s  zlib=%s\n", status_leitor($l),
            usa_fila($l) ? 'fila de saída (PDV normal)' : (tem_trace($l) ? 'trace' : 'selfcheckout.log'),
            defined $l->{fila_operador} ? $l->{fila_operador} : '-', vendas_dia($l), $TEM_ZLIB ? 'sim' : 'NÃO';
        my $janela = janela_ativa();
        printf "janela ativa: %s  pede senha do fiscal: %s\n", defined $janela ? $janela : '(xdotool não respondeu)',
            pede_senha_fiscal($janela) ? 'SIM' : 'não';
        return;
    }
    if (@ARGV && $ARGV[0] eq 'ajudante-balanca') { return ajudante_balanca($conf) }
    if (@ARGV && $ARGV[0] eq 'peso') {
        peso_conferencia($conf, $ARGV[1] || 0);
        return;
    }
    if (@ARGV && $ARGV[0] eq 'balanca') {
        # Só mostra (não envia nada): cada tara do selfcheckout.log atual comparada com o zero que
        # a balança vinha usando, e se ela ficou com peso.
        my $l = novo_leitor($conf);
        my $fmt = sub { my $v = shift; return '-' unless defined $v; (my $t = sprintf('%+.3f', $v)) =~ tr/./,/; $t };
        open my $f, '<', "$conf->{PASTA_LOGS_ACRUX}/selfcheckout.log" or die "selfcheckout.log: $!\n";
        my $hora_ant = '';
        while (my $linha = <$f>) {
            next unless $linha =~ /^(\S+) (\w+) \d+:/;
            my ($hora, $ev) = ($1, $2);
            # Virou o dia: o agente recomeça a referência (zerar_dia).
            if ($hora lt $hora_ant) { $l->{zero_balanca} = undef; $l->{balanca_com_peso} = undef; $l->{zero_errado} = 0; $l->{tara_errada} = undef }
            $hora_ant = $hora;
            my $zero = $l->{zero_balanca};
            acompanhar_tara($l, $ev, $linha, time);
            next unless $ev eq 'TaraBalancaConferencia';
            printf "%s  zero antes %s  ->  %s\n", $hora, $fmt->($zero), $l->{balanca_com_peso}
                ? 'FICOU COM PESO (' . $fmt->($l->{balanca_com_peso}[1]) . ' kg)'
                : 'ok, novo zero ' . $fmt->($l->{zero_balanca});
        }
        close $f;
        printf "limite: %s kg  |  zero atual: %s\n", $conf->{LIMITE_TARA_KG}, $fmt->($l->{zero_balanca});
        return;
    }
    if (@ARGV && $ARGV[0] eq 'historico') {
        # Só mostra o que seria enviado ao painel (não envia nada).
        my $dias = $ARGV[1] || $HISTORICO_DIAS;
        for (my $i = $dias; $i >= 0; $i--) {
            my $d = historico_do_dia($conf, time - $i * 86400) or next;
            printf "%s  vendas=%s  total=%s  contingencia=%s (%s)  chamados=%d  operadoras=%s\n", $d->{dia},
                defined $d->{vendas} ? $d->{vendas} : 'None', defined $d->{total} ? $d->{total} : 'None',
                defined $d->{contingencia} ? $d->{contingencia} : 'None', defined $d->{valorContingencia} ? $d->{valorContingencia} : 'None',
                scalar @{ $d->{chamados} },
                join(' ', map { "$_:$d->{operadoras}{$_}[0]/$d->{operadoras}{$_}[1]" } sort keys %{ $d->{operadoras} || {} }) || '-';
            my $hm = sub { defined $_[0] ? strftime('%H:%M', localtime($_[0] / 1000)) : '--:--' };
            printf "    turno op %s  %s-%s  notas=%d valor=%s  (vendas %s-%s)\n", $_->[0], $hm->($_->[1]), $hm->($_->[2]), $_->[3], $_->[4], $hm->($_->[5]), $hm->($_->[6])
                for sort { ($a->[5] || 0) <=> ($b->[5] || 0) } @{ $d->{turnos} || [] };
        }
        return;
    }
    for my $k (qw(TOKEN LOJA PDV)) { die "Configure $k em /etc/painel-self/agente.conf\n" if $conf->{$k} eq '' }

    my $leitor;
    if ($conf->{LER_LOGS_ACRUX} eq '1') {
        if (-d $conf->{PASTA_LOGS_ACRUX}) { $leitor = novo_leitor($conf) }
        else { registrar("Pasta de logs do AcruxPDV não encontrada: $conf->{PASTA_LOGS_ACRUX}") }
    }
    my $http = HTTP::Tiny->new(timeout => 8, agent => "painel-self-agente/$VERSAO");
    my $json = JSON::PP->new->utf8->canonical;
    # SERVIDOR pode ter vários endereços (espaço ou vírgula): o primeiro é o principal,
    # os outros (ex.: teste) recebem uma cópia com espera curta.
    my @urls = map { my $u = $_; $u =~ s{/$}{}; "$u/api/agente" } grep { length } split /[\s,]+/, $conf->{SERVIDOR};
    my $http2 = HTTP::Tiny->new(timeout => 3, agent => "painel-self-agente/$VERSAO");
    my $http_hist = HTTP::Tiny->new(timeout => 30, agent => "painel-self-agente/$VERSAO");
    my %conectado_em;
    # Histórico por painel: quando mandou, dias pendentes depois de falha, e a fila em leitura
    # (um dia por volta do laço, para não parar o envio do estado enquanto lê).
    my (%hist_em, %hist_pendente, %hist_fila, %hoje_em);
    my %situacao = (status => 'livre', vendasHoje => 0, totalHoje => 0);
    my %reconhecidos;
    my @taras_pendentes;  # taras manuais ainda não confirmadas pelo painel principal
    # "Ler balança" do painel: pedido recebido, resposta a mandar no próximo envio e a porta achada.
    my ($pedido_balanca, $leitura_balanca, $esperando_balanca, %porta_balanca);
    # Atualização pedida pelo painel (1.29): o pedido, a situação mandada ao painel, a espera pela
    # resposta do ajudante e se esta versão já avisou o ajudante que fala com o painel.
    my ($atualizar, $atualizacao, $esperando_atualizacao, $confirmou);
    my $http_arquivo = HTTP::Tiny->new(timeout => 30, agent => "painel-self-agente/$VERSAO");
    # Vozes do self (1.30): situação mandada ao painel, versão conferida, próxima conferência e a
    # espera pela resposta do ajudante.
    my ($vozes, $vozes_versao, $esperando_vozes);
    my $vozes_proxima = 0;
    # O ajudante voltou esta versão depois de uma atualização que não falou com o painel: manda o motivo.
    if (-f "$DIR_BALANCA/revertido" && !-l "$DIR_BALANCA/revertido" && open(my $fh, '<', "$DIR_BALANCA/revertido")) {
        my $r = eval { $json->decode(do { local $/; <$fh> }) };
        close $fh;
        unlink "$DIR_BALANCA/revertido";
        if (ref $r eq 'HASH' && ($r->{pedido} // '') =~ /^\d{1,15}$/) {
            $atualizacao = { pedido => 0 + $r->{pedido}, estado => 'revertido', texto => substr($r->{texto} // '', 0, 200) };
            registrar("Atualização desfeita pelo ajudante: $atualizacao->{texto}");
        }
    }
    my $cond = {};
    # Tipo do caixa: definido no painel (cadastro). Vale o do principal; se ele não respondeu,
    # o do primeiro que respondeu.
    my $tipo_caixa = 'self';  # 'pdv' = PDV normal (com operador): só acompanha, sem alertas de self
    my %config_de;
    my $conectado = 0;
    my $ja_avisou = 0;
    my $proximo_envio = 0;
    my $ultimo = '';
    registrar("Agente $VERSAO | loja $conf->{LOJA} PDV $conf->{PDV} | painel $conf->{SERVIDOR} | logs AcruxPDV: " . ($leitor ? 'sim' : 'não'));

    my $alerta_atual = sub {
        my @cand = grep { !$reconhecidos{$_} } keys %$cond;
        return undef unless @cand;
        my ($tipo) = sort { ($PRIORIDADE{$b} || 1) <=> ($PRIORIDADE{$a} || 1) || $a cmp $b } @cand;
        return { alerta => $tipo, mensagem => $cond->{$tipo} };
    };

    while (1) {
        if ($leitor) {
            eval {
                atualizar_leitor($leitor);
                $situacao{status} = status_leitor($leitor);
                if (defined $leitor->{fila_estado}) {
                    # A operadora do turno (código do AcruxPDV), vazia com o caixa fechado. Vem da fila
                    # de saída em todos os caixas (no self, o usuário do self), mesmo quando o estado sai
                    # do selfcheckout.log ou do trace: antes só ia quando o estado vinha da fila.
                    my $op = $leitor->{fila_operador};
                    # O nome, quando a tabela de usuários do AcruxPDV tem; senão o código.
                    # (Confere a tabela mesmo com o caixa fechado: os nomes também vão ao painel.)
                    my $nome_op = nome_operador($op // '');
                    $situacao{operador} = ($op && $leitor->{fila_estado} ne 'fechado') ? ($nome_op // "Op. $op") : undef;
                }
                # Vendas de hoje pelo banco do AcruxPDV, relidas a cada 30 s; sem banco, pelas notas.
                if (time >= ($leitor->{proximo_banco} // 0)) {
                    $leitor->{proximo_banco} = time + 30;
                    $leitor->{banco_hoje} = [ vendas_banco($conf, strftime('%Y-%m-%d', localtime)) ];
                }
                if (@{ $leitor->{banco_hoje} || [] }) {
                    ($situacao{vendasHoje}, $situacao{totalHoje}) = @{ $leitor->{banco_hoje} };
                    $situacao{fonteVendas} = 'banco';
                } else {
                    $situacao{vendasHoje} = vendas_dia($leitor);
                    $situacao{totalHoje} = total_dia($leitor);
                    $situacao{fonteVendas} = undef;
                }
                $situacao{fiscal} = fiscal($leitor);
                # PDV normal: só a senha do fiscal vira alerta (peso, mensagem aberta e chamado são
                # situações de self e virariam alertas falsos aqui).
                $cond = $tipo_caixa eq 'pdv' ? condicoes_pdv() : condicoes($leitor);
                for (keys %reconhecidos) { delete $reconhecidos{$_} unless $cond->{$_} }  # sumiu: pode alertar de novo
                # Taras manuais: vão ao painel no próximo envio (já), até o principal confirmar.
                if (my @novas = @{ $leitor->{taras_manuais} }) {
                    $leitor->{taras_manuais} = [];
                    if ($tipo_caixa ne 'pdv') {
                        registrar('Tara manual na balança: ' . join(' ', map { defined $_ ? $_ : '-' } @{ $novas[-1] }));
                        @taras_pendentes = (@taras_pendentes, @novas);
                        splice @taras_pendentes, 0, @taras_pendentes - 50 if @taras_pendentes > 50;
                        $proximo_envio = 0;
                    }
                }
                1;
            } or registrar("Erro lendo logs do AcruxPDV: $@");
        }
        my $a = $alerta_atual->();
        my $chave = $situacao{status} . '|' . ($a ? $a->{alerta} : '');
        if (time >= $proximo_envio || $chave ne $ultimo) {
            $ultimo = $chave;
            $proximo_envio = time + $conf->{INTERVALO};
            my @enviando = @taras_pendentes;
            my $corpo = $json->encode({
                %situacao,
                loja => 0 + $conf->{LOJA}, pdv => 0 + $conf->{PDV},
                nome => ($conf->{NOME} ne '' ? $conf->{NOME} : undef),
                versao => $VERSAO, portaVnc => 0 + $conf->{PORTA_VNC},
                alerta => $a,
                leituraBalanca => $leitura_balanca,
                atualizacao => $atualizacao,
                vozes => $vozes,
                # O painel ignora as repetidas (mesmo horário).
                taras => [ map { {
                    t => 0 + $_->[0], kg => (defined $_->[1] ? 0 + $_->[1] : undef),
                    comAlerta => ($_->[2] ? JSON::PP::true : JSON::PP::false),
                    ok => (!defined $_->[3] ? undef : $_->[3] ? JSON::PP::true : JSON::PP::false),
                } } @enviando ],
            });
            for my $i (0 .. $#urls) {
                my $url = $urls[$i];
                my $r = ($i == 0 ? $http : $http2)->post($url, {
                    content => $corpo,
                    headers => { 'Content-Type' => 'application/json', Authorization => "Bearer $conf->{TOKEN}" },
                });
                my $antes = $conectado_em{$url};
                if ($r->{success}) {
                    my $resp = eval { $json->decode($r->{content}) } || {};
                    registrar("Conectado ao painel $url como " . ($resp->{id} || '?')) unless $antes;
                    $conectado_em{$url} = 1;
                    if ($i == 0 && @enviando) {
                        # O principal recebeu: tira da fila as que foram (pode ter chegado outra no meio).
                        my %foi = map { $_->[0] => 1 } @enviando;
                        @taras_pendentes = grep { !$foi{ $_->[0] } } @taras_pendentes;
                    }
                    $config_de{$url} = ref $resp->{config} eq 'HASH' ? $resp->{config} : {};
                    for my $cmd (@{ $resp->{comandos} || [] }) {
                        registrar("Comando do painel: " . ($cmd->{acao} || '') . ' (' . ($cmd->{usuario} || '') . ')');
                        # Liberado no painel: não reabrir enquanto a condição continuar.
                        if (($cmd->{acao} || '') eq 'liberar') { $reconhecidos{$_} = 1 for keys %$cond }
                        # Ler balança: lê logo depois deste envio e responde no próximo.
                        # Zerar balança: o mesmo caminho, com o "Z" antes da leitura.
                        $pedido_balanca = { n => 0 + $cmd->{pedido}, zerar => (($cmd->{acao} || '') eq 'zerar_balanca') }
                            if ($cmd->{acao} || '') =~ /^(ler|zerar)_balanca$/ && ($cmd->{pedido} // '') =~ /^\d{1,15}$/;
                        # Atualizar o agente (1.29): baixa deste mesmo painel, com o caixa livre.
                        if (($cmd->{acao} || '') eq 'atualizar_agente' && !$esperando_atualizacao
                            && ($cmd->{pedido} // '') =~ /^\d{1,15}$/ && ($cmd->{arquivo} // '') eq 'agente.pl'
                            && ($cmd->{sha256} // '') =~ /^[0-9a-f]{64}$/ && ($cmd->{versao} // '') =~ /^\d+\.\d+\.\d+-perl$/) {
                            (my $base = $url) =~ s{/api/agente$}{};
                            $atualizar = { n => 0 + $cmd->{pedido}, versao => $cmd->{versao}, sha => $cmd->{sha256}, base => $base, ate => time + $ATUALIZACAO_ESPERA };
                        }
                    }
                    # Conectado: hora de mandar o histórico? 30 dias na primeira vez, 2 a cada 6 h.
                    if (!$hist_fila{$url} && (!defined $hist_em{$url} || time - $hist_em{$url} >= $HISTORICO_A_CADA)) {
                        my $dias = delete $hist_pendente{$url};
                        $dias = defined $hist_em{$url} ? 2 : $HISTORICO_DIAS unless defined $dias;
                        $hist_em{$url} = time;
                        $hist_fila{$url} = { total => $dias, dias => [ map { time - $_ * 86400 } reverse 0 .. $dias ], itens => [] };
                        $hoje_em{$url} = time;
                    } elsif ($tipo_caixa eq 'pdv' && !$hist_fila{$url} && time - ($hoje_em{$url} || 0) >= $HOJE_A_CADA) {
                        # PDV normal: só o dia de hoje, para o painel ter as vendas por operadora do dia todo.
                        $hoje_em{$url} = time;
                        $hist_fila{$url} = { total => 0, dias => [time], itens => [] };
                    }
                } else {
                    # Avisa só na mudança (conectado -> sem conexão), para não encher o log.
                    registrar("Sem conexão com o painel $url ($r->{status}): " . substr($r->{content} || $r->{reason} || '', 0, 200))
                        if $antes || !defined $antes;
                    $conectado_em{$url} = 0;
                }
            }
            # A resposta da leitura foi neste envio (aos painéis que estavam no ar): não repete.
            $leitura_balanca = undef;
            # Atualização (1.29): avisa o ajudante que esta versão fala com o painel (senão ele volta
            # a anterior). Uma vez por início.
            if (!$confirmou && grep { $conectado_em{$_} } @urls) {
                $confirmou = 1;
                if ($> != 0 && -d $DIR_BALANCA && !-l $DIR_BALANCA && open(my $fh, '>', "$DIR_BALANCA/confirmado.tmp")) {
                    print $fh $VERSAO;
                    close $fh;
                    rename "$DIR_BALANCA/confirmado.tmp", "$DIR_BALANCA/confirmado";
                }
            }
            $conectado = $conectado_em{$urls[0]} ? 1 : 0;
            if (my ($url) = grep { $conectado_em{$_} && $config_de{$_} } @urls) {
                my $tipo = ($config_de{$url}{tipo} || '') eq 'pdv' ? 'pdv' : 'self';
                registrar('Tipo do caixa no painel: ' . ($tipo eq 'pdv' ? 'PDV normal (sem alertas de self)' : 'self-checkout')) if $tipo ne $tipo_caixa;
                $tipo_caixa = $tipo;
            }
        }
        # Atualização (1.29): espera o caixa livre (ou fechado), baixa, confere e passa ao ajudante,
        # que confere de novo, troca o arquivo e reinicia o agente (ver acompanhar_atualizacao).
        my $situacao_atualizacao = sub {
            my ($n, $estado, $texto) = @_;
            my $mudou = !$atualizacao || $atualizacao->{estado} ne $estado || ($atualizacao->{texto} // '') ne $texto;
            $atualizacao = { pedido => $n, estado => $estado, texto => $texto };
            if ($mudou) { registrar("Atualização: $estado ($texto)"); $proximo_envio = 0 }
        };
        if ($atualizar && !$esperando_balanca && !$esperando_vozes) {
            my $p = $atualizar;
            if ($> == 0 || !-d $DIR_BALANCA || -l $DIR_BALANCA) {
                $atualizar = undef;
                $situacao_atualizacao->($p->{n}, 'erro', 'sem o ajudante root neste caixa: atualize pelo instalar-todos.ps1');
            # Parado em "Retire os produtos" há 2 min conta como livre: o agente só lê os logs.
            } elsif (($situacao{status} // '') !~ /^(livre|fechado)$/ && !($leitor && parado_em_retire($leitor))) {
                if (time > $p->{ate}) {
                    $atualizar = undef;
                    $situacao_atualizacao->($p->{n}, 'erro', 'o caixa não ficou livre em ' . int($ATUALIZACAO_ESPERA / 60) . ' min');
                } else {
                    $situacao_atualizacao->($p->{n}, 'esperando', 'esperando o caixa ficar livre (ou parado em Retire os produtos há 2 min)');
                }
            } else {
                $atualizar = undef;
                $situacao_atualizacao->($p->{n}, 'instalando', "baixando a versão $p->{versao}");
                my $r = $http_arquivo->get("$p->{base}/api/agente/arquivo/agente.pl", { headers => { Authorization => "Bearer $conf->{TOKEN}" } });
                my $d = $r->{success} ? eval { $json->decode($r->{content}) } : undef;
                my $dados = ref $d eq 'HASH' ? do { require MIME::Base64; MIME::Base64::decode_base64($d->{conteudo} // '') } : '';
                my $erro = !$r->{success} ? "não baixei o arquivo ($r->{status})"
                    : ref $d ne 'HASH' ? 'resposta inválida do painel'
                    : conferir_agente($dados, $d->{assinatura}, $p->{sha}, $p->{versao});
                my $gravou = !$erro && open(my $f1, '>', "$DIR_BALANCA/novo.pl.tmp") && open(my $f2, '>', "$DIR_BALANCA/novo.sig.tmp");
                if ($gravou) {
                    binmode $f1;
                    print $f1 $dados;
                    print $f2 $d->{assinatura};
                    close $f1;
                    close $f2;
                    rename "$DIR_BALANCA/novo.pl.tmp", "$DIR_BALANCA/novo.pl";
                    rename "$DIR_BALANCA/novo.sig.tmp", "$DIR_BALANCA/novo.sig";
                    if (open(my $fh, '>', "$DIR_BALANCA/pedido.tmp")) {
                        print $fh "$p->{n} U $p->{sha}\n";
                        close $fh;
                        unlink "$DIR_BALANCA/resposta";
                        rename "$DIR_BALANCA/pedido.tmp", "$DIR_BALANCA/pedido";
                        $esperando_atualizacao = { n => $p->{n}, versao => $p->{versao}, ate => time + 60 };
                        $situacao_atualizacao->($p->{n}, 'instalando', "instalando a versão $p->{versao}");
                    } else {
                        $erro = 'não passei o pedido ao ajudante';
                    }
                } elsif (!$erro) {
                    $erro = "não gravei o arquivo novo em $DIR_BALANCA";
                }
                $situacao_atualizacao->($p->{n}, 'erro', $erro) if $erro;
            }
        }
        if ($esperando_atualizacao) {
            my $arq = "$DIR_BALANCA/resposta";
            my $r;
            if (-f $arq && open(my $fh, '<', $arq)) {
                my $txt = do { local $/; <$fh> };
                close $fh;
                $r = eval { $json->decode($txt) };
                undef $r unless ref $r eq 'HASH' && ($r->{pedido} // 0) == $esperando_atualizacao->{n};
            }
            my $n = $esperando_atualizacao->{n};
            if ($r) {
                unlink $arq;
                $esperando_atualizacao = undef;
                # Instalado: o ajudante para este agente em seguida e a versão nova avisa o painel.
                $situacao_atualizacao->($n, $r->{ok} ? 'instalando' : 'erro', $r->{ok} ? 'reiniciando o agente na versão nova' : ($r->{texto} || 'o ajudante não instalou'));
            } elsif (time > $esperando_atualizacao->{ate}) {
                $esperando_atualizacao = undef;
                $situacao_atualizacao->($n, 'erro', 'o ajudante não respondeu (reinstale o agente)');
            }
        }
        # "Ler balança": confere se o self está livre e passa o pedido ao ajudante (root); a resposta
        # dele vai ao painel no envio seguinte (já).
        my $responder = sub {
            my ($r) = @_;
            $leitura_balanca = $r;
            registrar('Leitura da balança pedida pelo painel: ' . ($r->{texto} // '') . ($r->{porta} ? " ($r->{porta})" : ''));
            $proximo_envio = 0;
        };
        if ($pedido_balanca && !$esperando_vozes) {
            my ($n, $zerar) = @{$pedido_balanca}{qw(n zerar)};
            $pedido_balanca = undef;
            if (!$leitor) {
                $responder->({ pedido => $n, texto => 'O agente não está lendo os logs do AcruxPDV neste caixa' });
            } elsif (status_leitor($leitor) ne 'livre' && ($zerar || !parado_em_retire($leitor))) {
                $responder->({ pedido => $n, texto => 'O self não está livre: leia com ele livre ou parado em Retire os produtos há 2 min' });
            } elsif ($> == 0) {
                my $r = eval { $zerar ? zerar_balanca_porta($conf, \%porta_balanca) : ler_balanca_porta($conf, \%porta_balanca) }
                    || { texto => 'Erro na balança: ' . substr($@ || '?', 0, 100) };
                $responder->({ %$r, pedido => $n });
            } elsif (-d $DIR_BALANCA && !-l $DIR_BALANCA && open(my $fh, '>', "$DIR_BALANCA/pedido.tmp")) {
                print $fh $zerar ? "$n Z\n" : "$n\n";
                close $fh;
                unlink "$DIR_BALANCA/resposta";
                rename "$DIR_BALANCA/pedido.tmp", "$DIR_BALANCA/pedido";
                $esperando_balanca = { pedido => $n, ate => time + 25 };
            } else {
                $responder->({ pedido => $n, texto => 'O ajudante da balança não está rodando neste caixa (reinstale o agente)' });
            }
        }
        if ($esperando_balanca) {
            my $arq = "$DIR_BALANCA/resposta";
            my $r;
            if (-f $arq && open(my $fh, '<', $arq)) {
                my $txt = do { local $/; <$fh> };
                close $fh;
                $r = eval { $json->decode($txt) };
                undef $r unless ref $r eq 'HASH' && ($r->{pedido} // 0) == $esperando_balanca->{pedido};
            }
            if ($r) {
                unlink $arq;
                $esperando_balanca = undef;
                $responder->($r);
            } elsif (time > $esperando_balanca->{ate}) {
                $responder->({ pedido => $esperando_balanca->{pedido}, texto => 'O ajudante da balança não respondeu (reinstale o agente)' });
                $esperando_balanca = undef;
            }
        }
        # Vozes do self (1.30): vale a do principal; se ele não mandou (painel sem a 1.30), a do
        # primeiro que mandou. Confere a pasta quando a versão muda e a cada $VOZES_A_CADA; o que
        # faltar baixa do painel e passa ao ajudante root (uma coisa por vez com a balança e a
        # atualização, que usam os mesmos arquivos do ajudante).
        my $situacao_vozes = sub {
            my ($estado, $texto, $faltando, $versao) = @_;
            my $mudou = !$vozes || $vozes->{estado} ne $estado || ($vozes->{texto} // '') ne $texto;
            $vozes = { estado => $estado, versao => $versao, faltando => 0 + ($faltando || 0), texto => $texto, em => int(Time::HiRes::time() * 1000) };
            if ($mudou) { registrar("Vozes: $estado ($texto)"); $proximo_envio = 0 }
        };
        if ($tipo_caixa eq 'self' && !$esperando_vozes && !$esperando_balanca && !$esperando_atualizacao && !$atualizar) {
            my ($url) = grep { $conectado_em{$_} && ref(($config_de{$_} || {})->{vozes}) eq 'HASH' } @urls;
            my $v = $url ? $config_de{$url}{vozes} : undef;
            if ($v && !($v->{ligado} && $v->{ligado} ne 'false')) {
                $situacao_vozes->('desligado', 'restauração das vozes desligada no painel', 0, undef)
                    unless $vozes && $vozes->{estado} eq 'desligado';
            } elsif ($v && ($v->{versao} // '') =~ /^[0-9a-f]{16}$/ && (time >= $vozes_proxima || $v->{versao} ne ($vozes_versao // '') || ($vozes && $vozes->{estado} eq 'desligado'))) {
                $vozes_versao = $v->{versao};
                $vozes_proxima = time + $VOZES_A_CADA;
                (my $base = $url) =~ s{/api/agente$}{};
                my %cab = (headers => { Authorization => "Bearer $conf->{TOKEN}" });
                my $qs = "loja=$conf->{LOJA}&pdv=$conf->{PDV}";
                my $r = $http_arquivo->get("$base/api/agente/vozes?$qs", \%cab);
                my $m = $r->{success} ? eval { $json->decode($r->{content}) } : undef;
                my $lista = ref $m eq 'HASH' ? validar_lista_vozes($m->{arquivos}) : undef;
                my $versao = ref $m eq 'HASH' ? ($m->{versao} // '') : '';
                if (!$r->{success}) {
                    $situacao_vozes->('erro', "não baixei a lista de vozes ($r->{status})", 0, undef);
                    $vozes_proxima = time + 120;
                } elsif (ref $m eq 'HASH' && !$m->{ligado}) {
                    $situacao_vozes->('desligado', 'restauração das vozes desligada no painel', 0, undef);
                } elsif (!$lista || $versao !~ /^[0-9a-f]{16}$/) {
                    $situacao_vozes->('erro', 'lista de vozes inválida vinda do painel', 0, undef);
                } else {
                    my @faltam = grep { (sha256_voz("$PASTA_VOZES/$_->{nome}") // '') ne $_->{sha256} } @$lista;
                    if (!@faltam) {
                        $situacao_vozes->('ok', qtd_vozes(scalar @$lista) . ' conferidas', 0, $versao);
                    } elsif ($> != 0 && (!-d $DIR_BALANCA || -l $DIR_BALANCA)) {
                        $situacao_vozes->('sem_ajudante', scalar(@faltam) . ' vozes faltando, mas o ajudante root não está rodando (reinstale o agente)', scalar @faltam, $versao);
                    } else {
                        $situacao_vozes->('restaurando', 'baixando ' . scalar(@faltam) . ' de ' . qtd_vozes(scalar @$lista), scalar @faltam, $versao);
                        require Digest::SHA;
                        my (@baixados, $erro);
                        for my $a (@faltam) {
                            my $ra = $http_arquivo->get("$base/api/agente/vozes/arquivo/$a->{fonte}?$qs", \%cab);
                            my $d = $ra->{success} ? $ra->{content} : '';
                            if (!$ra->{success} || length($d) > $VOZES_LIMITE || Digest::SHA::sha256_hex($d) ne $a->{sha256} || !parece_mp3($d)) {
                                $erro = "a voz $a->{fonte} baixada não confere (sha256/MP3)";
                                last;
                            }
                            push @baixados, [ $a->{nome}, $a->{sha256}, $d ];
                        }
                        if ($erro) {
                            $situacao_vozes->('erro', $erro, scalar @faltam, $versao);
                            $vozes_proxima = time + 120;
                        } elsif ($> == 0) {
                            my $g = gravar_vozes(\@baixados);
                            my @ainda = grep { (sha256_voz("$PASTA_VOZES/$_->{nome}") // '') ne $_->{sha256} } @$lista;
                            $g->{ok} && !@ainda
                                ? $situacao_vozes->('restaurado', qtd_vozes(scalar @faltam, 'gravada'), 0, $versao)
                                : $situacao_vozes->('erro', $g->{texto} || 'vozes ainda não conferem', scalar @ainda, $versao);
                        } else {
                            my $pasta = "$DIR_BALANCA/vozes";
                            mkdir $pasta, 0700 unless -d $pasta || -l $pasta;
                            if (-l $pasta || !-d $pasta) {
                                $situacao_vozes->('erro', "não criei $pasta", scalar @faltam, $versao);
                            } else {
                                if (opendir(my $dh, $pasta)) { unlink map { "$pasta/$_" } grep { !/^\.\.?$/ } readdir $dh; closedir $dh }
                                my $ok = 1;
                                for my $b (@baixados) {
                                    if (open(my $fh, '>', "$pasta/$b->[0]")) { binmode $fh; print $fh $b->[2]; close $fh } else { $ok = 0 }
                                }
                                my $n = int(Time::HiRes::time() * 1000) % 10**15;
                                if ($ok && open(my $fl, '>', "$DIR_BALANCA/vozes.lista.tmp")) {
                                    print $fl map { "$_->[0] $_->[1]\n" } @baixados;
                                    close $fl;
                                    rename "$DIR_BALANCA/vozes.lista.tmp", "$DIR_BALANCA/vozes.lista";
                                    if (open(my $fp, '>', "$DIR_BALANCA/pedido.tmp")) {
                                        print $fp "$n V\n";
                                        close $fp;
                                        unlink "$DIR_BALANCA/resposta";
                                        rename "$DIR_BALANCA/pedido.tmp", "$DIR_BALANCA/pedido";
                                        $esperando_vozes = { n => $n, ate => time + 60, lista => $lista, versao => $versao, faltam => scalar @faltam };
                                    } else { $ok = 0 }
                                }
                                $situacao_vozes->('erro', "não passei as vozes ao ajudante ($DIR_BALANCA)", scalar @faltam, $versao) unless $ok;
                            }
                        }
                    }
                }
            }
        }
        if ($esperando_vozes) {
            my $arq = "$DIR_BALANCA/resposta";
            my $r;
            if (-f $arq && open(my $fh, '<', $arq)) {
                my $txt = do { local $/; <$fh> };
                close $fh;
                $r = eval { $json->decode($txt) };
                undef $r unless ref $r eq 'HASH' && ($r->{pedido} // 0) == $esperando_vozes->{n};
            }
            my $e = $esperando_vozes;
            if ($r) {
                unlink $arq;
                $esperando_vozes = undef;
                my @ainda = grep { (sha256_voz("$PASTA_VOZES/$_->{nome}") // '') ne $_->{sha256} } @{ $e->{lista} };
                if ($r->{ok} && !@ainda) {
                    $situacao_vozes->('restaurado', qtd_vozes($e->{faltam}, 'gravada'), 0, $e->{versao});
                } else {
                    $situacao_vozes->('erro', $r->{ok} ? 'gravou, mas ' . scalar(@ainda) . ' vozes ainda não conferem' : ($r->{texto} || 'o ajudante não gravou as vozes'), scalar @ainda, $e->{versao});
                    $vozes_proxima = time + 120;
                }
            } elsif (time > $e->{ate}) {
                $esperando_vozes = undef;
                $situacao_vozes->('erro', 'o ajudante não respondeu (reinstale o agente)', $e->{faltam}, $e->{versao});
                $vozes_proxima = time + 120;
            }
        }
        # Nomes de operadoras achados no cache (só código e nome): o painel junta os de todos os
        # caixas, porque só os PDVs da loja 1 têm a tabela inteira. Só o principal; falhou, 10 min.
        if (%{ $OPERADORES{novos} } && $conectado_em{$urls[0]} && time >= $OPERADORES{tentar_em}) {
            my %nomes = %{ $OPERADORES{novos} };
            (my $url_op = $urls[0]) =~ s{/api/agente$}{/api/agente/operadores};
            my $r = $http_hist->post($url_op, {
                content => $json->encode({ loja => 0 + $conf->{LOJA}, pdv => 0 + $conf->{PDV}, versao => $VERSAO, nomes => \%nomes }),
                headers => { 'Content-Type' => 'application/json', Authorization => "Bearer $conf->{TOKEN}" },
            });
            if ($r->{success}) {
                for (keys %nomes) { delete $OPERADORES{novos}{$_} if ($OPERADORES{novos}{$_} // '') eq $nomes{$_} }
                registrar('Nomes de operadoras enviados ao painel: ' . scalar(keys %nomes));
            } else {
                registrar("Não foi possível enviar os nomes das operadoras ($r->{status}); tenta de novo em 10 min");
                $OPERADORES{tentar_em} = time + 600;
            }
        }
        # Histórico: lê um dia por volta; quando terminar, manda tudo de uma vez.
        if (my ($url) = grep { $hist_fila{$_} } @urls) {
            my $fila = $hist_fila{$url};
            if (@{ $fila->{dias} }) {
                my $item = eval { historico_do_dia($conf, shift @{ $fila->{dias} }) };
                push @{ $fila->{itens} }, $item if $item;
            } else {
                delete $hist_fila{$url};
                my $r = $http_hist->post("$url/historico", {
                    content => $json->encode({ loja => 0 + $conf->{LOJA}, pdv => 0 + $conf->{PDV}, versao => $VERSAO, dias => $fila->{itens} }),
                    headers => { 'Content-Type' => 'application/json', Authorization => "Bearer $conf->{TOKEN}" },
                });
                if ($r->{success}) {
                    my $resp = eval { $json->decode($r->{content}) } || {};
                    registrar(sprintf('Histórico (%d dias) enviado a %s: %s dia(s) de vendas atualizados, %s chamado(s) recuperado(s)',
                        $fila->{total}, $url, $resp->{diasVendas} // '?', $resp->{chamados} // '?'));
                } else {
                    registrar("Não foi possível enviar o histórico a $url ($r->{status}); tenta de novo em 10 min");
                    $hist_pendente{$url} = $fila->{total};
                    $hist_em{$url} = time - $HISTORICO_A_CADA + 600;
                }
            }
        }
        sleep 1;
    }
}

principal();
