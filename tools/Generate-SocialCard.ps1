# Optional authoring tool; the generated PNG is committed, never generated at deployment.
Add-Type -AssemblyName System.Drawing
$bitmap = New-Object System.Drawing.Bitmap 1200,630
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$graphics.Clear([System.Drawing.Color]::FromArgb(12,14,14))
$white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(244,246,241))
$muted = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(165,175,170))
$title = New-Object System.Drawing.Font 'Arial',62,([System.Drawing.FontStyle]::Bold)
$text = New-Object System.Drawing.Font 'Arial',26
$graphics.DrawString('LetItSync',$title,$white,74,150)
$graphics.DrawString('Listen to Music Together in Sync',$text,$white,78,265)
$graphics.DrawString('Across devices. With output and Bluetooth latency compensation.',$text,$muted,78,345)
$bitmap.Save((Join-Path $PSScriptRoot '../public/social-card.png'),[System.Drawing.Imaging.ImageFormat]::Png)
$title.Dispose(); $text.Dispose(); $white.Dispose(); $muted.Dispose(); $graphics.Dispose(); $bitmap.Dispose()
