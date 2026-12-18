#!/usr/bin/perl
# Painel Self-Checkout: instalação do agente pedida pelo servidor do painel ("Instalar agente").
#
# É o ÚNICO comando que a chave do instalador do painel pode rodar neste caixa: no
# /root/.ssh/authorized_keys ela fica com command="/opt/painel-self/receber-instalacao.pl" e
# from="<IPs dos painéis>". Quem tiver a chave e estiver no servidor do painel só consegue
# entregar um pacote; nada é instalado se algum arquivo não tiver a assinatura da chave do
# Painel Self (a mesma da "Atualizar"; a chave privada fica só no PC da TI).
#
# Entrada (stdin, JSON): { "arquivos": { "<nome>": "<base64>", ... }, "assinaturas": { ...assinaturas.json } }
use strict;
use warnings;
use JSON::PP;
use MIME::Base64 ();
use Digest::SHA ();
use Math::BigInt;

$ENV{PATH} = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
umask 022;

my $CHAVE = 'ba534dabadce2a8c2f8bdf2fff19551734b0bf46357faa8bce9f95bafacc2aecc4010fcc9e63f694246504208a5bf78ea6dddb1348134fe9bfcdf8ef5de5d7b3b370f707ec2fcd59d3bf1ec2d5be3ba10a14cadf8e2485f71c7301e80832c548d65b180ef05c52107dc7b2dbaf2b89f67b5a3c64783b844bf5ab24ee4e017a75d67f574ce49fac2044941c145a765af5c5327509033b34b5757e62be53a77a6cd4d2822a6a755087a415cb30d8d6d1886f9a5b338125015b362fe62850e547e3f36be957308f9f5124e721a2489509d645dca1cd2842eb037e2378eda3bae7a8d5d2243cee55697d299692d250f0ada383c3bf0d64541b8d6ccbd0277d8d0efe75892fcf1305b859571f356ae995fe594c19eb823997903284266c31f4c085216cfc9b29c801aceac6ab14f334bb64cd02a4a25215b8883b4ca469f69fba3a411b0dcc1cef1be2fc10a8a44e79628f3057e6a30a258cbe0721e7d395d2e600146bc00c822a1c3c790f5e6e47396067b86601d04741675bb0e1da3e756270763f';
my @ARQUIVOS = qw(agente.py agente.pl agente.conf instalar.sh painel-self-agente.service receber-instalacao.pl chave-instalador.pub);
my $LIMITE = 8 * 1024 * 1024;
my $PASTA = '/tmp/painel-self';

sub sair { print "ERRO: $_[0]\n"; exit 2 }

# RSA PKCS#1 v1.5 com SHA-256 (igual ao agente).
sub assinatura_valida {
    my ($dados, $b64) = @_;
    my $sig = MIME::Base64::decode_base64($b64 // '');
    my $k = length($CHAVE) / 2;
    return 0 unless $CHAVE =~ /^[0-9a-f]+$/ && length($sig) == $k;
    my $n = Math::BigInt->new('0x' . $CHAVE);
    my $m = Math::BigInt->new('0x' . unpack('H*', $sig))->bmodpow(65537, $n);
    (my $hex = lc $m->as_hex) =~ s/^0x//;
    $hex = ('0' x (2 * $k - length $hex)) . $hex;
    my $t = '3031300d060960864801650304020105000420' . Digest::SHA::sha256_hex($dados);
    return $hex eq '0001' . ('ff' x ($k - length($t) / 2 - 3)) . '00' . $t ? 1 : 0;
}

# Um pedido por vez.
open(my $trava, '>', '/var/run/painel-self-instalacao.lock') or sair('não abri a trava');
flock($trava, 6) or sair('já tem uma instalação em andamento neste caixa');

binmode STDIN;
my $entrada = '';
while (read(STDIN, my $bloco, 65536)) {
    $entrada .= $bloco;
    sair('pacote grande demais') if length($entrada) > $LIMITE;
}
my $pedido = eval { JSON::PP->new->decode($entrada) };
sair('pacote inválido') unless ref $pedido eq 'HASH' && ref $pedido->{arquivos} eq 'HASH' && ref $pedido->{assinaturas} eq 'HASH';
my $inst = $pedido->{assinaturas}{instalacao};
sair('pacote sem as assinaturas da instalação (rode node deploy\\assinar-agente.mjs)') unless ref $inst eq 'HASH';

my %dados;
for my $nome (@ARQUIVOS) {
    my $b64 = $pedido->{arquivos}{$nome};
    sair("falta $nome no pacote") unless defined $b64 && !ref $b64;
    my $d = MIME::Base64::decode_base64($b64);
    my $a = $inst->{$nome};
    sair("$nome sem assinatura") unless ref $a eq 'HASH';
    sair("$nome não é o que foi assinado (sha256)") unless Digest::SHA::sha256_hex($d) eq ($a->{sha256} // '');
    sair("$nome com assinatura inválida: não foi assinado pela chave do Painel Self") unless assinatura_valida($d, $a->{assinatura});
    $dados{$nome} = $d;
}
for my $nome (keys %{ $pedido->{arquivos} }) {
    sair("arquivo não esperado no pacote: $nome") unless grep { $_ eq $nome } @ARQUIVOS;
}
print "Pacote conferido: todos os arquivos assinados pela chave do Painel Self.\n";

# Pasta nova, só do root (nunca reaproveita o que já estava lá).
system('rm', '-rf', $PASTA);
mkdir($PASTA, 0700) or sair("não criei $PASTA");
for my $nome (@ARQUIVOS) {
    open(my $fh, '>', "$PASTA/$nome") or sair("não gravei $nome");
    binmode $fh;
    print {$fh} $dados{$nome};
    close $fh;
}
chdir $PASTA or sair("não entrei em $PASTA");
$| = 1;
open(STDERR, '>&', \*STDOUT);
exec('sh', 'instalar.sh') or sair('não rodei o instalar.sh');
