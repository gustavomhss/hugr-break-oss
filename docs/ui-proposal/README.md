# HuGR Break — proposta navegável

Proposta de redesign para a [issue #2](https://github.com/gustavomhss/hugr-break-oss/issues/2), baseada no [handoff de design](https://github.com/gustavomhss/hugr-break-oss/blob/e155d60e3f3432bf34e5fc09c1c1abf514707acb/README.md) e no [PR funcional #1](https://github.com/gustavomhss/hugr-break-oss/pull/1).

O protótipo demonstra abrir um projeto, descobrir testes, aplicar uma condição a um caso ou grupo, rodar a suíte, acompanhar/cancelar, entender o resultado e guardar a regra para repetição. Ele usa evidências capturadas do runtime real; os controles do navegador **não executam projetos locais**.

## Revisar a proposta

Destino da proposta navegável: https://hugr-break-design.pairedcat32.chatgpt.site

A publicação do link será confirmada no comentário de entrega da issue #2. Esta branch preserva a fonte e as evidências para a revisão, com base fixa no runtime. Abra `site/index.html` por um servidor HTTP estático; a aplicação carrega `site/evidence.json`.

- [Caderno de design](site/design-notes.html)
- [Verificação desta entrega](docs/VERIFICATION.md)
- [Captura desktop](site/screenshots/desktop.jpg)
- [Captura mobile](site/screenshots/mobile.jpg)

## Arquivos

- `site/`: aplicação estática e `evidence.json` com respostas reais da reprodução.
- [docs/DESIGN.md](docs/DESIGN.md): decisões de UX, estados, comportamento desktop/mobile e fronteiras da proposta.
- [docs/RUNTIME-CONTRACT.md](docs/RUNTIME-CONTRACT.md): capacidades existentes, ajustes de frontend e contratos necessários no runtime.
- [docs/VERIFICATION.md](docs/VERIFICATION.md): QA da proposta, revisão independente e replay real da regra baixada.
- `dist/screenshots/`: capturas reais desktop e celular da proposta.

## Base verificada

Runtime fixado em `1b9fa81aab21822d4f68a5737d80ce4860759a88`, Node **24.22.3**, Linux x64. A reprodução ocorreu antes do desenho, usando `npm ci --ignore-scripts`, `npm run build` e a fixture `tests/fixtures/suite-consumer` do handoff.

| Caso | Suíte | Falha |
| --- | --- | --- |
| Disco cheio / Checkout | 9 passaram, 2 falharam | 2/3, em `other.json` |
| Disco cheio / Checkout / alvo `order.tmp` | 11 passaram | 2/3, em `order.tmp` |
| Renomear / save an order / alvo `order.tmp` | 11 passaram | 1/1, em `order.tmp` |
| Renomear / save an order / sem alvo exato | 11 passaram | 1/1, em `order.tmp` |
| Disco cheio / save an order / sem alvo exato | 10 passaram, 1 falhou | 1/1, em `other.json` |
| Renomear / Checkout / sem alvo exato | 11 passaram | 2/3, em `order.tmp` |
| Disco cheio / can read a saved order | 11 passaram | 0/1; replay CLI retorna 3 |
| Cancelamento controlado | Interrompida | Evidência incompleta |

Selecionar um grupo restringe a **injeção**; `npm test` inteiro continua rodando. A suíte mantém suas asserções. O cancelamento foi observado com uma cópia temporária da fixture usando um processo lento controlado. A suíte grande e as transições temporizadas do protótipo são material de design identificado, não novos resultados de execução.

## Reproduzir a referência funcional

```sh
git clone --branch feat/test-suite-faults https://github.com/gustavomhss/hugr-break-oss.git
cd hugr-break-oss
git checkout --detach 1b9fa81aab21822d4f68a5737d80ce4860759a88
npm ci --ignore-scripts
npm run build
repo="$PWD"
demo="$(mktemp -d)"
cp tests/fixtures/suite-consumer/* "$demo/"
cd "$demo"
node "$repo/dist/cli.js" ui --no-open
```

Use Node 24.22.3 ou 26.14.0, conforme o [CI do commit](https://github.com/gustavomhss/hugr-break-oss/actions/runs/47244730531). Na janela local, descubra testes, aplique Disco cheio a Checkout e rode. Para o caso recuperado, selecione save an order, Erro ao renomear e o alvo `order.tmp`. Salve `break.fault.json` no projeto e execute `node "$repo/dist/cli.js" test`.

O RC público precede o draft da UI; o comando fixado acima evita depender de uma versão ainda não publicada dessa integração.

Na CI, use checkouts irmãos `project/` e `break-runtime/`. Instale e execute a suíte em `working-directory: project`; compile o Break em `working-directory: break-runtime`. O replay usa `node ../break-runtime/dist/cli.js test --fault ./break.fault.json`. Isso preserva a descoberta do `node --test` do projeto: uma cópia aninhada em `project/.break-runtime` poderia acrescentar testes do próprio Break à suíte.

## Verificação da referência nesta entrega

```sh
node --import tsx --test --test-concurrency=1 tests/test-ui.test.ts tests/test-suite.test.ts
```

Resultado: **2 testes passaram, 0 falharam**. Cobertura existente inclui seleção, export/CLI, output, cancelamento, cleanup de fixture-service e rejeição de requests obsoletos/origem incorreta. A qualificação do novo frontend é separada dessa execução do runtime.

## Revisão

O próximo checkpoint é revisão de design. Esta proposta não fecha a issue, altera o PR #1, publica o runtime, nem implementa os novos contratos documentados. O código e a publicação da proposta são independentes da instalação do usuário.
