# HuGR Break — proposta de experiência

## Objetivo e checkpoint

Abrir um projeto, encontrar um grupo ou teste, aplicar uma condição e entender o que aconteceu. O gesto principal é **arrastar “Disco cheio” para Checkout e rodar a suíte**. Cliques, toque e teclado oferecem o mesmo percurso. A suíte existente mantém a responsabilidade pelos testes, pelo setup e pelas asserções; o Break controla a condição e mostra a evidência de sua aplicação.

Esta entrega é uma **proposta navegável para revisão de design**, vinculada à [issue #2](https://github.com/gustavomhss/hugr-break-oss/issues/2). O [PR #1](https://github.com/gustavomhss/hugr-break-oss/pull/1) continua sendo a referência funcional. A proposta não substitui o runtime nem afirma que o redesign está integrado ao pacote npm. A issue deve permanecer aberta até a revisão do design e a decisão sobre implementação.

## Base factual

O [handoff](https://github.com/gustavomhss/hugr-break-oss/blob/e155d60e3f3432bf34e5fc09c1c1abf514707acb/README.md), suas capturas desktop/mobile e o código no commit [`1b9fa81aab21822d4f68a5737d80ce4860759a88`](https://github.com/gustavomhss/hugr-break-oss/commit/1b9fa81aab21822d4f68a5737d80ce4860759a88) foram lidos antes do desenho. A suíte de exemplo foi executada no runtime real em Linux x64, Node 24.22.3, antes de começar a proposta.

| Experimento reproduzido | Resultado da suíte inteira | Aplicação da falha | Arquivo atingido |
| --- | --- | --- | --- |
| Descobrir testes, sem falha | 11 passaram; saída 0 | Não se aplica | Não se aplica |
| Disco cheio em Checkout, sem alvo exato | 9 passaram, 2 falharam; saída 1 | 2 dos 3 corpos selecionados | `other.json` |
| Disco cheio em Checkout, alvo `order.tmp` | 11 passaram; saída 0 | 2 dos 3 corpos selecionados | `order.tmp` |
| Erro ao renomear em Checkout / save an order, alvo `order.tmp` | 11 passaram; saída 0 | 1 de 1 corpo selecionado | `order.tmp` |
| Erro ao renomear em Checkout / save an order, sem alvo exato | 11 passaram; saída 0 | 1 de 1 corpo selecionado | `order.tmp` |
| Disco cheio em Checkout / save an order, sem alvo exato | 10 passaram, 1 falhou; saída 1 | 1 de 1 corpo selecionado | `other.json` |
| Erro ao renomear em Checkout, sem alvo exato | 11 passaram; saída 0 | 2 dos 3 corpos selecionados | `order.tmp` |
| Disco cheio em can read a saved order | 11 passaram; saída 0 | 0 de 1; falha não ocorreu | Nenhum |
| Cancelar processo lento controlado | Interrompida; saída 130 | Evidência incompleta | Desconhecido |

Os números de aprovação/falha vêm da saída capturada do reporter Node; não são campos estruturados do API atual. O cancelamento separado utilizou uma cópia temporária da fixture com comando lento controlado, `node stall.mjs`, para observar a operação. Não é uma alegação de que a suíte normal demora vários segundos.

As respostas reais, os dois exports de regra e os replays CLI estão em [`dist/evidence.json`](../site/evidence.json). Prefixos temporários de caminhos absolutos foram substituídos por `<project>`, `<cancellation-project>` e `<break>` para apresentação. Contagens, códigos, nomes, caminhos relativos e durações foram preservados.

## Decisões de UX

### A execução e a injeção têm escopos distintos

O botão diz **Rodar suíte**. O resumo diz **Falha em Checkout · 3 testes**. A interface não promete executar só os testes selecionados: o comando continua sendo `npm test` inteiro. Essa distinção aparece antes do primeiro experimento e acompanha o resultado.

### Primeiro uso com uma ação concreta

O primeiro contato apresenta o projeto e a ação de descobrir testes. A informação “executa `npm test` para encontrar os testes” aparece junto da ação. A interface não pede JSON, a reconstrução das asserções ou a criação de cenários proprietários.

O runtime atual abre no projeto escolhido pelo diretório do terminal. A proposta hospedada permite explorar o exemplo e explica esse ponto de entrada local; ela não tem acesso ao disco do visitante. Um seletor de pastas dentro do produto exigiria uma integração local adicional.

### Uma bancada de trabalho, sem painel de métricas genérico

A navegação da suíte fica à esquerda, a composição e o resultado do experimento no centro, e as duas condições disponíveis em uma paleta. O alvo e a condição formam uma única atribuição visível. A hierarquia dá prioridade ao nome do grupo/teste, ao escopo e à ação principal; códigos de erro e detalhes técnicos aparecem como apoio.

A paleta contém apenas o que a referência executa: **Disco cheio / ENOSPC / escrita** e **Erro ao renomear / EIO / rename**. Rede, latência, consumo de recursos e Omni não fazem parte desta prova.

### Direção visual

Superfícies claras e sólidas criam uma área de trabalho legível. Carvão concentra o contraste da ação principal e do terminal; terracota identifica a condição aplicada e aproxima paleta, alvo e resumo. Verde, vermelho e âmbar ficam reservados aos significados de resultado. Bordas finas, volumes discretos nos ícones e espaçamento consistente dão definição sem transparências ou brilho decorativo.

A tipografia é Inter, com monospace reservado a nomes de arquivo, códigos e comandos. O desktop mantém árvore, composição e paleta simultâneas. Em largura de celular, a navegação entre testes, experimento e resultado organiza o mesmo fluxo em etapas; toque e teclado oferecem alternativas ao gesto de arrastar.

### Suíte grande sem perder identidade

Arquivos são agrupadores de navegação, grupos e casos mantêm ícones/tipos distintos, e a busca mantém contexto de arquivo e ancestrais. Grupos podem ser recolhidos. O caso literal `Checkout > unrelated literal name` permanece um caso raiz, e `Shared name` como grupo difere de `Shared name` como teste. A interface não reconstrói a hierarquia separando texto por `>`.

As identidades duplicadas ficam indisponíveis com explicação acessível. A lista deve renderizar progressivamente em grandes acervos. O modo de suíte grande da proposta é **sintético e identificado como tal**: demonstra navegação e densidade, sem apresentar resultados inventados como execução real.

### Arrastar é um atalho; aplicar continua acessível

Uma condição arrastada pode ser solta em um alvo válido. A alternativa é selecionar um caso/grupo e acionar a condição por clique, toque ou teclado. O foco visível, nomes acessíveis e mensagens de aplicação dão confirmação equivalente. A identidade completa permanece no resumo mesmo quando o nome da árvore é truncado.

No celular, busca/seleção e experimento são seções sequenciais, e os controles principais permanecem alcançáveis sem arrastar. Não se exige precisão de mouse nem movimento horizontal para completar o fluxo.

### Uma condição por experimento

Aplicar outra condição substitui a anterior. Remover limpa a atribuição. A UI não sugere empilhar falhas: a API atual aceita uma seleção e um preset por execução. O alvo exato é uma opção secundária, em caminho relativo ao projeto; sua ausência significa a primeira operação elegível no corpo de cada teste selecionado.

### O arquivo real é parte do resultado

“Disco cheio em Checkout” atinge `other.json` na fixture padrão, porque essa escrita precede o trecho que trata a recuperação de `order.tmp`. A proposta mostra esse arquivo efetivo. A opção de alvo exato permite direcionar um novo experimento; ela não altera retroativamente o resultado anterior.

### Dois resultados independentes

O resultado tem dois blocos de igual importância: **a suíte passou/falhou** e **a falha aconteceu em quantos testes**. Um resultado verde do runner com zero aplicações recebe a explicação de que a condição não foi exercitada. Aplicação parcial não significa, por si só, que o Break falhou: alguns testes podem não alcançar a operação elegível.

Um teste sem registro de aplicação não recebe uma explicação causal inventada. No exemplo de leitura, a fonte da fixture comprova a ausência de escrita; no produto geral, explicar o motivo exato depende de telemetria adicional. Cancelamento deixa a evidência como incompleta, sem porcentagem normal de cobertura.

### Resultado vinculado ao experimento que o produziu

Cada execução guarda seleção, arquivo, preset, alvo exato e versão da descoberta. Editar a próxima tentativa não renomeia o resultado anterior. Repetir usa a configuração do resultado; salvar exporta essa configuração, sem depender do rascunho atual.

O histórico demonstrado no navegador é uma conveniência do protótipo, não prova de persistência no runtime. Retomar um resultado após refresh ou exportar uma execução antiga após nova descoberta exige um contrato durável ou a preservação local da regra já validada.

### A regra aparece depois de testar

Salvar revela `break.fault.json`, o comando de repetição e o uso na CI. O arquivo preserva `selection.file`, `selection.names` e `selection.kinds`, além da condição e do alvo opcional. JSON é uma saída útil do fluxo, não a linguagem de onboarding.

A CI precisa distinguir a saída da suíte da saída do wrapper: quando a suíte passa mas nenhum teste da seleção recebe a falha, o CLI retorna 3. Uma seleção de grupo com ao menos um hit satisfaz o critério atual, mesmo com aplicação parcial. A proposta não promete um gate de 100% por teste.

## Estados a revisar

| Etapa | Estados e transições esperados |
| --- | --- |
| Projeto | Exemplo disponível; instrução para abrir o projeto local; projeto sem comando suportado |
| Descoberta | Pronto para executar `npm test`; carregando; saída ao vivo; cancelando; falhou com entradas; vazio/não compatível; tentar novamente |
| Busca e seleção | Arquivo/grupo/caso; grupo recolhido; busca sem resultados; nomes iguais de tipos distintos; duplicata indisponível; suíte grande |
| Atribuição | Sem seleção; seleção sem condição; arrastar/aplicar; substituir; remover; alvo exato inválido; pronto |
| Execução | Resumo imutável; saída; controles incompatíveis bloqueados; cancelar; encerrando; concluído |
| Resultado | Suíte falhou + 2/3 hits; suíte passou + 2/3; suíte passou + 1/1; suíte passou + 0/1; cancelado/evidência incompleta |
| Repetição | Repetir snapshot; editar nova tentativa; salvar regra; copiar/baixar; instrução local e CI |
| Sessão | Seleção obsoleta; sessão perdida; reabrir/descobrir novamente sem declarar sucesso inexistente |

## Fronteira da proposta

Os controles de navegador reproduzem estados e evidências capturadas. Animação, tempo de transição, navegação de histórico e a suíte grande são material de design. Não representam execução remota do projeto do visitante nem medidas de latência do runtime.

Os ajustes que precisam de API estão em [RUNTIME-CONTRACT.md](RUNTIME-CONTRACT.md). Nenhuma alteração nesses contratos é afirmada como entregue por esta proposta.

## Verificação realizada na referência

- Instalação com `npm ci --ignore-scripts` e build do commit fixado.
- Descoberta e sete experimentos pela API local real, incluindo o gesto básico sem alvo exato em caso e grupo.
- Export de regras, replay bem-sucedido via CLI e caso sem aplicação com saída 3.
- Saída parcial e cancelamento pela API real usando fixture lenta controlada.
- `node --import tsx --test --test-concurrency=1 tests/test-ui.test.ts tests/test-suite.test.ts`: **2/2 passaram**. Esses testes existentes cobrem também cleanup de serviços de fixture, identidade da seleção, replay, polling e rejeição de chamadas obsoletas/origem incorreta.
- [CI original](https://github.com/gustavomhss/hugr-break-oss/actions/runs/47244730531) reconciliada com o mesmo SHA: Linux x64, Node 24.22.3 e 26.14.0, concluída com sucesso.

A verificação do protótipo visual é uma etapa separada. A evidência acima não prova automaticamente a implementação do redesign, responsividade, contraste ou acessibilidade do novo frontend.
