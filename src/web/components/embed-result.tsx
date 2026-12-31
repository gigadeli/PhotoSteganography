import { ChevronRightIcon } from 'lucide-react'
import { useMemo, useState, type ReactNode, type Ref } from 'react'
import { Download, Notes } from '@/components/form-parts'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Table, TableBody, TableCell, TableHead, TableRow } from '@/components/ui/table'
import { bytes, resultNotes } from '@/lib/messages'
import { canSaveToPhotos, saveToPhotos } from '@/lib/photos'
import type { EmbedReport, Mode, Requests } from '../protocol.ts'

interface EmbedResultProps {
  ref: Ref<HTMLElement>
  request: Requests['embed']
  report: EmbedReport
}

export function EmbedResult({ ref, request, report }: EmbedResultProps) {
  const { shown, folded } = resultNotes(request.mode, report.notices)
  return (
    <section id="embed-result" ref={ref} tabIndex={-1} aria-label="結果" className="grid min-w-0 gap-3.5 wrap-anywhere outline-none">
      <h2 className="font-semibold">埋め込みました。取り出しも確認済みです</h2>
      <Save original={request.image.name} mode={request.mode} data={report.image} />
      <Notes notes={shown} />
      <div className="grid gap-1.5">
        <Fold id="embed-notes" label={`ほかの注意 ${folded.length} 件`}>
          <div className="pt-1.5 pl-5">
            <Notes notes={folded} />
          </div>
        </Fold>
        {report.simulation.length > 0 && <Trials rows={report.simulation} />}
      </div>
    </section>
  )
}

/** 保存のボタン。iPhone では、写真ライブラリとファイルのどちらにも保存できるようにする */
function Save({ original, mode, data }: { original: string; mode: Mode; data: Uint8Array }) {
  const [failed, setFailed] = useState(false)
  const file = useMemo(() => {
    const isPng = data[0] === 0x89
    // 形式に合う拡張子を付け、元の写真と取り違えない名前にする
    const name = `${original.replace(/\.[^.]*$/, '')}-out.${isPng ? 'png' : 'jpg'}`
    return new File([new Uint8Array(data)], name, { type: isPng ? 'image/png' : 'image/jpeg' })
  }, [original, data])

  if (!canSaveToPhotos(file)) {
    return (
      <Download name={file.name} data={data}>
        保存({bytes(data.length)})
      </Download>
    )
  }
  // 写真アプリから送ると変換されやすいので、ファイルで送る場合はファイルへの保存を主にする
  const isPhotosFirst = mode === 'sns'
  const toFiles = (
    <Download name={file.name} data={data} variant={isPhotosFirst ? 'link' : 'default'} className={isPhotosFirst ? '' : 'flex-1'}>
      ファイルに保存
    </Download>
  )
  const toPhotos = (
    <Button
      type="button"
      variant={isPhotosFirst ? 'default' : 'link'}
      size={isPhotosFirst ? 'lg' : 'link'}
      className={isPhotosFirst ? 'flex-1' : ''}
      onClick={() => saveToPhotos(file, () => setFailed(true))}
    >
      写真に保存
    </Button>
  )
  return (
    <>
      <div className="flex items-center gap-5">
        {isPhotosFirst ? toPhotos : toFiles}
        {isPhotosFirst ? toFiles : toPhotos}
      </div>
      <p id="save-steps" className="text-sm">
        {failed
          ? '共有メニューを開けませんでした。「ファイルに保存」を使ってください'
          : '「写真に保存」を押したら、開いたメニューで「画像を保存」を選びます'}
      </p>
    </>
  )
}

/** 開いたときだけ中身を見せる 1 行 */
function Fold({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <Button id={id} type="button" variant="link" size="link" className="group items-start justify-start text-left text-sm whitespace-normal no-underline">
          <ChevronRightIcon className="mt-0.75 transition-transform group-data-[state=open]:rotate-90" />
          {label}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  )
}

/** 縮小と再圧縮を試した結果。要点を見出しにし、内訳は開いたときに見せる */
function Trials({ rows }: { rows: EmbedReport['simulation'] }) {
  const passed = rows.filter((row) => row.recovered === true).length
  return (
    <Fold id="embed-trials" label={`縮小と再圧縮を ${rows.length} 通り試し、${passed} 通りで取り出せました`}>
      <Table className="mt-1 ml-3 w-auto">
        <TableBody>
          {rows.map(({ name, recovered }) => (
            <TableRow key={name} className="border-0 hover:bg-transparent">
              <TableHead scope="row" className="h-auto py-0.5 font-normal">
                {name}
              </TableHead>
              <TableCell className={recovered === false ? 'py-0.5 text-destructive' : 'py-0.5'}>
                {recovered === null ? '試せない' : recovered ? '取り出せた' : '取り出せない'}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Fold>
  )
}
